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
- **Recommendation: use the IP only as an in-memory rate-limit/sampling key, never persist it.** Persisting IPs in D1 would create a new PII store, add a D1 write per request (defeating the purpose), and trigger retention questions. In-memory matches the existing ingest limiter's documented approximation ("per-isolate protection, not a distributed quota"). A durable cross-isolate solution (Durable Object counter or D1-backed counting) is out of scope for the minimal patch — future work.

## Minimal patch proposal

**Principle: throttle the logging, never the 401.** The gate keeps returning 401 for every bad request (fail-closed, operator can always retry with the correct token — no lockout possible). Only the D1 write is sampled.

### New helper — `src/lib/security/ratelimit.ts` (append; reuses existing patterns)
`createAuthFailureSampler({ perIpPerMinute = 5, globalPerMinute = 600, windowMs = 60_000 })` — per-IP+action window tracking (count, suppressed, windowStart) + global counter; `check(key, now)` returns `{ log, flushSummary? }`; window rollover emits exactly one summary event for the suppressed burst; `reset()` for tests. Export a singleton `authFailureSampler`.

### Call-site change — `src/lib/security/admin.ts`
Sampled wrappers `logAuthFailureSampled(db, ip, action, detail)` and `logUnprotectedAdminSampled(...)` (signatures of the originals unchanged): check sampler; if `flushSummary`, write one summary event (`"${action}: N further failed attempts suppressed in 60s window"`); if `log`, write the normal event.

### Call-site change — `src/index.ts:93-94` (adminGate, the only place both are called)
```ts
if (!env.ADMIN_TOKEN) await logUnprotectedAdminSampled(env.DB, clientIp(req), action);
else await logAuthFailureSampled(env.DB, clientIp(req), action);
```
(`clientIp` already imported at `src/index.ts:57` for ingest.)

### Bounds achieved
- Per IP + action: at most **6 D1 writes/minute** (5 individual + 1 summary). A single-IP flood of 30,000/min becomes 6 rows/min (~5,000× reduction).
- Global: at most **600 logged events/minute per isolate** even under a distributed flood; excess dropped silently (401s still flow).
- Audit signal preserved: first 5 failures per IP logged in full; every suppressed burst produces exactly one summary row with its count. No history deleted; summaries are additive.
- Operator impact: zero. Legitimate mistyped tokens are far below threshold and still log individually. No request blocking, no lockout, no token-state change.
- Deliberately **not** in this patch: retention/auto-deletion of old `security_events` (operator decision — audit history must not be deleted silently); cross-isolate counting (Durable Object — future work); any change to the 401 path, token check, or kill switch.

## Automated tests to add (`test/security.test.mjs`, tests 27–32)
- **27 — flood sampling bounds writes**: 100 unauthenticated requests to `GET /api/tasks` → all 100 return 401, but `security_events` gains ≤ 6 rows (5 individual + 1 summary), not 100.
- **28 — legitimate mistakes still log individually**: 3 wrong-token attempts → exactly 3 rows; a subsequent correct-token call returns 200 (operator not locked out).
- **29 — per-IP independence**: 10 failures from IP-A and 10 from IP-B (via `CF-Connecting-IP`) → each IP gets its own 5 + summary.
- **30 — global budget**: sampler with tiny `globalPerMinute` (e.g. 3, injectable via factory) across many distinct IPs → total logged rows ≤ budget + summaries; 401s still returned for every request.
- **31 — fail-closed unchanged under flood**: during the test-27 loop, every response is 401 with `error: 'admin token required'`; a valid-token request interleaved mid-flood still succeeds.
- **32 — window rollover resumes logging**: advance the clock past 60 s after a suppressed burst (injectable `now`) → next failure logs individually again, and a summary row for the suppressed burst exists.

## Verdict
**Patch now — safe and minimal.** The vulnerability is real and trivially exploitable on a public URL; the binding damage is platform-quota exhaustion (full Worker DoS for the day), not storage. The fix is small (~45 lines reusing proven patterns, 2-line adminGate change, 6 tests), changes no auth decision, cannot lock out the operator, preserves the audit signal, deletes no history. Document-only would leave an exploitable quota-exhaustion vector live through the hackathon demo window (freeze 1 Dec 02:00 WITA). Recommended sequencing: implement sampler + tests, `npm test` (expect 112/112) + `npx tsc --noEmit`, commit on the Phase 5.2 branch, redeploy via the KV-chunk route, re-run production smoke tests (including a 20-request unauthenticated burst against `/api/tasks` confirming ≤ 6 new rows). Retention policy for `security_events` stays a documented operator decision, not part of this patch.
