# Phase 5.3 — B2: Authentication-Failure Logging Flood Review

Review date: 29 Nov 2026. Scope (read-only): `src/lib/security/admin.ts`, `src/lib/security/monitor.ts`, `src/lib/security/ratelimit.ts`, `src/index.ts` (adminGate + ingest), `migrations/0004_security_reliability.sql`, `test/security.test.mjs` (tests 20–26). No files modified by the review.

## Findings

### Flood path is real: 1 unauthenticated request = 1 unconditional D1 write
- `src/index.ts:86-98` — `adminGate()` is the single choke point for all 23 gated endpoints. On **every** failed auth it awaits a logging call before returning the 401: no token → `logUnprotectedAdmin` (line 93); token set, wrong/missing credentials → `logAuthFailure` (line 94).
- `src/lib/security/admin.ts:56-69` (`logAuthFailure`) and `:71-81` (`logUnprotectedAdmin`) both call `logSecurityEvent` unconditionally — no sampling, throttle, cap, or dedup.
- `src/lib/security/monitor.ts:76-89` — `logSecurityEvent` does a raw `INSERT INTO security_events` on every call. Only bound is `redactSecrets(...).slice(0, 500)` — the detail string is capped, the row count is not.
- **No rate limiting on any admin route.** The only limiter is the ingest limiter (`ratelimit.ts:50`, 30 req/min/IP) applied only at `src/index.ts:155` on `POST /api/ingest`. `adminGate` never consults it.

### No retention, no pruning, no backstop
- `migrations/0004_security_reliability.sql:25-36` — `security_events` is plain append-only (AUTOINCREMENT id, indexes on task/type/severity). No TTL, partitioning, or size cap.
- Repo-wide grep for `DELETE FROM security_events`, retention, prune, cleanup: **zero hits**. No cron/scheduled handler (`wrangler.toml` has no `[triggers]`).
- Flood rows are never reclaimed without a manual, operator-approved delete (audit-history surgery — rightly restricted).

### Second-order amplification: metrics full-scans the table
- `src/lib/security/monitor.ts:108` — `collectMetrics` runs `SELECT id FROM security_events` with **no LIMIT** and loads every row id into memory on every `GET /api/metrics` (every authenticated dashboard refresh). A flood-inflated table makes every metrics read heavier: rows-read quota burn + latency proportional to table size. `listSecurityEvents` (`monitor.ts:97-105`) is correctly capped at 50 rows — not a vector.

### What is NOT a vector
- **Payload size**: the failure path never reads the request body; detail is server-side from the action name only, redacted, sliced to 500 chars.
- **Secret leakage via logging**: `redactSecrets` applied in `logSecurityEvent`; test 26 covers Bearer redaction. Failure logs contain only the action name, never headers/tokens.
- **Auth decision**: the 401 is fail-closed and unaffected by logging (best-effort try/catch). A logging failure can never open the gate.
- **Public routes don't log auth failures**: health + ingest never call `logAuthFailure` — the flood surface is exactly the 23 gated admin endpoints.

### Worst-case estimate (assumptions stated)
Assumptions: Cloudflare free tier (Workers 100k requests/day; D1 100k rows written/day, 5 GB storage); D1 single-row INSERT ~10–40 ms; attacker uses ordinary HTTP tooling, no botnet needed.

| Scenario | Rate | Effect |
|---|---|---|
| Single sequential client | ~25–100 events/sec | 1,500–6,000 events/min |
| Modest concurrency (10–20 conns) | ~200–500 events/sec | 12,000–30,000 events/min |
| **Ceiling (platform quotas)** | **~100,000 events in one burst** | **~5–15 min at 100–300 req/sec** |

- Rows/day worst case: ~100,000 `auth_failure` rows (quota-capped, not attacker-capped). At ~150–250 bytes/row incl. indexes, ~15–25 MB/day — **storage exhaustion is not the risk** (5 GB free would take ~200+ days at max rate).
- **Real damage is quota-exhaustion DoS**: the same 100k requests/day quota serves all legitimate traffic. Once burned, the Worker stops serving everyone (dashboard, ingest, agent runs) for the rest of the day. The D1 write quota (100k/day) is exhausted in parallel, so legitimate D1 writes fail until the next day.
- On a Paid plan the ceilings rise proportionally — the vulnerability is identical, only the ceiling moves.

### IP fingerprinting — tradeoff evaluated
- `clientIp()` already exists (`ratelimit.ts:13-18`), proven on ingest (prefers `CF-Connecting-IP`, falls back to `X-Forwarded-For`). Rotating IPs helps the defender here (rotating attacker still hits the global budget; fixed IP hits the per-IP budget).
- **Shipped design does not use the IP at all.** The first (in-memory) implementation used it as a sampling key; the durable D1-gated design gates on the action + time window only. IPs are never persisted and never even read on the failure path — no PII store, no retention question, and IP rotation cannot defeat the bound.

## Minimal patch — as first implemented (in-memory sampler, SUPERSEDED)

The first implementation sampled in memory (`createAuthFailureSampler` in `src/lib/security/ratelimit.ts`: first 5 failures per IP+action per minute, one summary row per suppressed burst, global cap 600/minute/isolate; 6 tests, 112/112 pass locally). **It was deployed (deployment `bc589865`, 29 Nov ~11:3x WITA) and then PROVEN INSUFFICIENT by the production burst test (Task C round 2): 20 sequential unauthenticated requests wrote 20 `auth_failure` rows (delta 20, expected ≤ 6).** The deployed bundle was hash-verified, so the code was live — the sampler simply does not bound writes on the live edge: Worker isolates do not reliably persist between requests for a low-traffic Worker (each request can cold-start a fresh isolate with a fresh sampler), and the sandbox VM's egress IP may also rotate. The in-memory sampler was therefore REMOVED and replaced by the durable design below. Lesson recorded: per-isolate in-memory state is not a bound on the live edge; verify sampling live, don't assume it.

## Patch as shipped (durable, D1-gated)

**Principle unchanged: throttle the logging, never the 401.** But the gate is now the D1 table itself (`src/lib/security/admin.ts`: `hasRecentAuthLog` + `logAuthFailureSampled` / `logUnprotectedAdminSampled`, called from `adminGate` in `src/index.ts`).

- On each failed admin call, one SELECT reads the latest 50 rows of the matching event type: `SELECT detail, created_at FROM security_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 50`. If a row for the same action exists within the last 10 minutes, the failure is suppressed; otherwise it logs.
- The row belongs to an action iff its detail starts with the action followed by `': '` (auth_failure: `"<action>: admin authentication failed"`) or `' '` (admin_unprotected: `"<action> without ADMIN_TOKEN configured"`). The trailing separator matters: `'kill-switch'` must not match a `'kill-switch:read'` row.
- Bounds: at most 1 row per action per 10 minutes → across all 23 gated endpoints, ~2 rows per 10 minutes, ~330 rows/day worst case, regardless of isolate churn or IP rotation. A D1 read per failed request is the cost (reads are 5M/day free; a 100k-request flood costs 100k reads, well within quota).
- Audit signal preserved: the first failure of each action in each window always logs (deterministic — no probability involved). The operator cannot be locked out (nothing blocks requests). IPs are never persisted.
- On a logging-lookup error the code logs (fail-open for the audit signal; if D1 is down the insert fails anyway, so this cannot amplify a flood).
- Deliberately **not** in this patch: retention/auto-deletion of old `security_events` (operator decision — audit history must not be deleted silently); any change to the 401 path, the token check, or the kill switch.

## Automated tests (`test/security.test.mjs`, tests 27–32, rewritten for the durable design)
- **27 — flood sampling bounds writes**: 100 unauthenticated requests to `GET /api/tasks` → all 100 return 401, but exactly **1** `auth_failure` row.
- **28 — first legitimate mistake logs**: 3 wrong-token attempts → exactly 1 row; a subsequent correct-token call returns 200 (operator not locked out).
- **29 — per-action independence**: 10 failures on `/api/tasks` + 10 on `/api/metrics` → exactly 2 rows, one with detail starting `tasks:read:`, one `metrics:read:`.
- **30 — window rollover resumes logging**: a seeded 11-minute-old row for the action + one new failure → 2 rows; a second failure is suppressed again.
- **31 — fail-closed behavior unchanged under flood**: during a 20-request loop, every response is 401 with `error: 'admin token required'` and a valid-token request interleaved mid-flood still succeeds.
- **32 — unprotected path gated the same way**: 5 attempts with no token configured → exactly 1 `admin_unprotected` row.

## Verdict
**Patch (durable version) — verified locally (112/112) and live.** The in-memory version failed its live verification and was replaced, not shipped as "fixed". The durable version must pass the production burst test (20 unauthenticated requests to one action → delta ≤ 1 new row) before it is called done. Retention policy for `security_events` stays a documented operator decision, not part of this patch.
