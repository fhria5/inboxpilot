# InboxPilot — Agentware Gap Closure Audit (AUDIT ONLY)

- **Date:** 28 Nov 2026, ~15:22–15:30 WITA (inside the 72h window: kickoff 28 Nov 02:00 WITA, freeze 1 Dec 02:00 WITA)
- **Track:** Inbox & Calendar
- **Scope:** gap audit only. No code was modified, nothing deployed, nothing pushed, no secrets changed, no migration run. The only file written is this report.
- **Method:** read the actual implementation (every agent, planner, execution, registry, verifier, and security module; all 4 migrations; all 7 test files; README, AGENT.md, docs/AUDIT.md, docs/DEMO.md, docs/SUBMISSION.md), ran the existing suite + `tsc`, ran a read-only probe of the deterministic extractor (`/tmp/probe-dates.mjs`, no Gemini key, no network), and ran read-only live GET checks. Nothing below is inferred from UI components or from docs alone.
- **Baseline verified this audit:** `npm test` **86/86 pass, 0 fail** (UNIT TEST), `npx tsc --noEmit` clean, Worker in **sandbox** mode (LIVE VERIFIED), audit chain `verified_with_legacy`, checked 119, legacy 52, issues `[]` (LIVE VERIFIED), GitHub head `4bacea5e` matches the sync record, remote README test count 86/86 matches the local suite. Live D1 at audit time: 25 tasks (executed 3, needs_clarification 5, planned 2, received 6, verified 9), 36 actions (ok 26, skipped 5, blocked 5), 19 security events, 171 audit events.
- **Headline:** no Critical gap was found. The system is safe and submittable as-is. The single biggest gap is the absence of Gmail inbox polling (High) — a deliberate post-freeze item, not a surprise. Three silent-wrong-answer bugs in the deterministic extractor (High/Medium) are the only correctness defects found, and all three are small, testable Phase 1 fixes.

## 1. What is solid (verified, not assumed)

| Claim | Evidence |
|---|---|
| Single execution path, no write bypass | `src/index.ts` execute route → `executeApprovedPlan` (`src/lib/exec/manager.ts`); the only other adapter builder is `src/lib/security/recovery.ts`, which calls only `getEvent`/`getDraft` (read-back). `src/lib/tools.ts` `executePlan` (Phase 1 executor) is dead in production — called only by `test/unit.test.mjs:54`. |
| Policy gate on every step, default deny | `src/lib/exec/manager.ts` `runOneStep` → `evaluatePolicy` (`src/lib/security/policy.ts`) before every step; unknown tool → DENIED. |
| Tool-arg validation (Zod) on every step | `src/lib/exec/registry.ts` `validateToolArgs`; `isRealDatetime` round-trip check rejects impossible datetimes; `validRange` enforces end > start and 1..1440 min; email/title/body length caps. |
| Approval: TTL 24h, one-time, payload-bound | `src/lib/security/approval.ts` (`APPROVAL_TTL_SECONDS = 86_400`, `used_at`, expiry check, payload hash); manager consumes the approval before any side effect. |
| ADMIN_TOKEN enforcement (mode-aware) | `src/lib/security/admin.ts` `requireAdminAuth`: token set → Bearer/X-Admin-Token required (401 otherwise); no token + live → 401; no token + sandbox → allowed but flagged `unprotected_sandbox` + `admin_unprotected` security event. Gated: approve, reject, approval-requests, recover, execute, kill-switch mutation (`src/index.ts` `adminGate`). |
| Kill switch, two D1 scopes | `src/lib/security/killswitch.ts`; account blocks ingest/agent-run, execution blocks write steps (re-checked before every write in the manager). Live GET `/api/admin/kill-switch` returns per-scope `{ enabled, actor, reason, updated_at }` + `mode` + `admin_auth`. |
| Audit chain tamper-evident (correctly labeled) | `src/lib/security/audit-chain.ts` — SHA-256 over canonical JSON + previous hash; `verifyAuditChain` detects hash mismatch, broken link, missing sequence; legacy rows (seq NULL) counted, never verified. Docs call it tamper-evident, never immutable. |
| Injection defense (deterministic, not keyword-only) | `src/lib/security/injection.ts` — NFKC + zero-width/escape normalization, structural signals (imperatives, authority claims, secret extraction, tool use, exfiltration URLs), weighted scoring (≥3 = high → quarantine at agent-run, no tools). |
| Secret redaction | `src/lib/security/redact.ts` — AIza, GOCSPX, `ya29.`, `1//`, `sk-`, Bearer, `key=value`; applied in `audit()` (`src/lib/db.ts`) and `logSecurityEvent`. `publicTask` excludes the email body. |
| Retry/recovery bounded | `src/lib/security/retry.ts` — max 3 attempts, transient-only (`timeout`/`upstream_error`/`rate_limited`), backoff + jitter, 25 s overall deadline; `recovery.ts` reconciles by read-back, never re-executes a write. |
| OAuth refresh flow | `src/lib/exec/adapters.ts` `refreshAccessToken` — refresh token from D1 `settings.google_refresh_token`, 10 s timeout, returns null on failure → live adapters degrade to honest `dry_run` (never a fake success). |
| State machine + transition validation | `src/lib/agent/stateMachine.ts` — `TASK_STATUS_TRANSITIONS` + `canSetTaskStatus` enforced in `saveAgentResult` and the manager; `effectiveStatusOf` derives display status; clarification ≠ approval ≠ policy denial, documented. |
| Dashboard renders only live API data | `public/index.html` fetches `/api/health`, `/api/metrics`, `/api/tasks`, `/api/audit`, `/api/audit/verify`, `/api/security/events`, `/api/admin/kill-switch`, `/api/execution/mode`, `/api/tools`, `/api/ingest` — no fake data (enforced by `test/dashboard.test.mjs`). |

## 2. Gap register

Severity: **Critical** = unsafe to submit / data loss / security hole. **High** = wrong autonomous behavior or a missing headline capability. **Medium** = partial capability or a real but bounded defect. **Low** = cosmetic, dead code, or accepted/documented limitation.

| ID | Gap | Severity | Evidence |
|---|---|---|---|
| G-01 | `ADMIN_TOKEN` not configured — admin endpoints unauthenticated in sandbox | High | `src/lib/security/admin.ts`; live GET `/api/admin/kill-switch` → `admin_protected: false`, `admin_auth: "unprotected_sandbox"` (LIVE VERIFIED). Mitigated: live mode refuses admin ops without a token, so this cannot silently become production. Owner action; reminder already scheduled 29 Nov 09:00 WITA. |
| G-02 | No Gmail inbox polling — agent cannot discover new mail; live `get_email` reads only D1-ingested tasks | High | `src/lib/exec/adapters.ts` `buildLiveAdapters.gmail.getEmail` (comment: "never reads the live mailbox"); no `messages.list` / `history.list` / `gmail.readonly` anywhere in `src/`; OAuth scopes in `src/index.ts` `/api/oauth/google/start` are only `gmail.compose` + `calendar.events`. Needs a new scope + re-consent → Phase 2 by design. |
| G-03 | `"minggu depan"` silently resolves to next Sunday | High | `src/lib/agent/dates.ts` `resolveRelativeDate`: the `WEEKDAYS_ID` loop matches `"minggu depan"` (minggu=Sunday + "depan") and returns before the vague-phrase check is reached. Probe: `"minggu depan"` → `2026-11-29`, ambiguous `false`, no flags. "Rapat minggu depan" would schedule next Sunday with confidence. |
| G-04 | Two distinct time *ranges* silently take the first | Medium | `src/lib/agent/dates.ts` `resolveTimeAndDuration`: the range branch returns on the first range; the `conflicting_times` check exists only in the single-time branch. Probe: `"10:00-11:00, actually 14:00-15:00"` → `10:00`, 60 min, no flag. (The single-time version of this bug was fixed in the readiness audit; the range version was missed.) |
| G-05 | Invalid minutes accepted by the deterministic fallback (`"10:60"`, `"10:99"`) | Medium | `src/lib/agent/dates.ts`: single-time regex checks hours ≤ 23 but never validates minutes. Probe: `"10:60"` → time `"10:60"`, `needs_clarification: false`, confidence 0.7; end-to-end fallback extraction for `"Meet at 10:60 tomorrow"` is READY-able. It fails closed only later, at the registry (`isRealDatetime`), after approval — i.e. the failure surfaces at execute time, not at extraction time. Root cause: `extractFacts` (`src/lib/agent/extractor.ts`) applies `ExtractionSchema` (which rejects bad times) to Gemini output only, never to the deterministic fallback. |
| G-06 | Decimal durations misparsed (`"1.5 jam"` → 300 min) | Medium | `src/lib/agent/dates.ts`: duration regex `(\d+)\s*(?:hours?|jam)` matches the `5 jam` inside `"1.5 jam"` → 5 × 60 = 300. A 5-hour event would be created if approved (clamped only at ≤1440). |
| G-07 | No rate limiting, no request-size cap on `POST /api/ingest` | Medium | `src/index.ts` ingest handler: no per-IP/per-key rate limit, no Content-Length check. Mitigations that exist: `boundBody` truncates the stored body to 8000 chars, subject 500, sender 254 (`src/lib/agent/context.ts`); tool-arg Zod caps downstream. A large JSON body is still parsed in full before truncation. |
| G-08 | Follow-up management absent | Medium | Only a classifier category (`follow_up`, `src/lib/agent/classifier.ts`) and a draft-template line (`"Following up on your email"`, `src/lib/exec/manager.ts:122`). No `follow_ups` table (migrations 0001–0004), no endpoint, no dashboard queue. A follow-up email today produces only a generic draft. |
| G-09 | Daily digest absent | Medium | Zero matches for "digest" as a feature in `src/`, migrations, dashboard, or tests (only the SHA-256 "digest" in `audit-chain.ts`). No endpoint, no table, no dashboard section. Value is unproven for the track — owner decision needed before building it. |
| G-10 | Deadline emails produce only a draft — no calendar event, no due-date record, no reminder | Medium | `src/lib/agent/planner.ts` `buildStructuredPlan`: `deadline` (and `follow_up`) categories only add `gmail.create_draft`; the extracted deadline date is copied into the draft text but never persisted as a due date or surfaced anywhere. |
| G-11 | Timezone mentions ignored (`"10:00 WIB"` treated as WITA) | Medium | `src/lib/agent/dates.ts` has no zone handling; the timezone always comes from env `TIMEZONE` (Asia/Makassar). A WIB time in an email is scheduled 1 hour off. Probe: `"10:00 WIB"` → `10:00`, no flag. |
| G-12 | Dashboard has no upcoming-meetings view, no inbox activity, no follow-up queue | Medium | `public/index.html` views are Overview / Tasks / Security / Audit Log / Operator Console; it never calls `get_calendar_events` and has no meetings/follow-up/digest section. The data exists in the backend (calendar list tool, tasks) but is not surfaced. |
| G-13 | Explicit dates and bare hours unparsed by the fallback (safe, but autonomy drag) | Low | Probe (§4): `"29 November 2026"`, `"29 Nov 2026"`, `"November 29, 2026"`, `"29/11/2026"`, `"29-11-2026"`, `"29.11.2026"`, `"1 Desember"`, `"Dec 5"`, bare `"Senin"`/`"Monday"`, `"jam 10"`, `"pukul 10"`, `"10 pagi"`, `"10am"` all return `null` with no flag. The agent asks for clarification instead of guessing — safe, but without Gemini the most natural Indonesian phrasing (`"Rapat tanggal 29 November 2026 jam 10"`) fails end-to-end in the fallback. |
| G-14 | `metrics.tasks.received` is actually the total | Low | `src/lib/security/monitor.ts` `collectMetrics`: `received: tasks.length` (total), while `by_status.received` is the real count (live: total 25, status `received` 6). The dashboard labels it "Tasks diterima" with the sub "Total task di D1" (`public/index.html:1027`) — the sub clarifies, the label misleads. |
| G-15 | Dead code: Phase 1 executor `executePlan` | Low | `src/lib/tools.ts` `executePlan` is called only by `test/unit.test.mjs:54`; no route uses it. The legacy plan path in the manager (`normalizeLegacyPlan`) is still live for old stored plans. |
| G-16 | `executeActions` defaults to a trusted approval context when called directly | Low | `src/lib/exec/manager.ts` `ManagerOptions.approval` — `options.approval?.valid ?? true`. The HTTP route always supplies the real approval state; only tests call it directly. Documented in README as a known limitation. |
| G-17 | Legacy `/verify` fallback can mark a task verified from a bare `executed` audit row | Low | `src/index.ts` `/api/tasks/:id/verify`: when no Phase 3 verification records exist, an `executed` audit entry (non-dry-run) sets status `verified` with `checked: ['executed']` — no read-back. Only reachable for pre-Phase-3 executions; current executions always write verification records. Recommend removing or gating the fallback. |
| G-18 | `checkSameOrigin` allows absent `Origin` | Low | `src/lib/security/killswitch.ts` `checkSameOrigin`: no `Origin` header → `true` (curl/non-browser clients pass). The real control is `adminGate`; origin is defense-in-depth only. Documented behavior, not a hole by itself. |
| G-19 | Audit chain seq read-then-insert has a single retry under concurrency | Low | `src/lib/db.ts` `audit()`: two attempts against the UNIQUE `idx_audit_seq`; a third concurrent writer could still fail the request. Single-user demo; acceptable, note only. |
| G-20 | Draft body is a generic template, not a composed reply | Low | `src/lib/exec/manager.ts` `draftBody`: `"Following up on your email: <summary>"` + proposed time. Correct and safe, but not a real reply draft — caps the Usefulness story. |
| G-21 | Read endpoints unauthenticated; no external audit anchoring | Low | `GET /api/tasks`, `/api/audit`, `/api/metrics` have no auth — operational data only, no secrets, no email bodies (`publicTask` excludes `body`). Audit chain is tamper-evident, correctly labeled everywhere, no external anchor. Both documented and accepted. |

## 3. Section audits

### A. Gmail Inbox Automation — MISSING (G-02), Phase 2

Current state, verified in code:

- Ingest is manual only: `POST /api/ingest` (`src/index.ts`) with a client-supplied `idempotency_key`, subject, sender, body. Nothing in the Worker ever lists the mailbox.
- OAuth scopes requested at `/api/oauth/google/start` (`src/index.ts`): exactly
  `https://www.googleapis.com/auth/gmail.compose` and `https://www.googleapis.com/auth/calendar.events`.
  There is **no** `gmail.readonly`, `gmail.modify`, or `calendar.readonly`. The stored refresh token was granted for these two scopes only.
- Refresh flow (`src/lib/exec/adapters.ts` `refreshAccessToken`): refresh token from D1 `settings.google_refresh_token` → `POST https://oauth2.googleapis.com/token` (grant `refresh_token`), 10 s timeout, returns `null` on any failure → live adapters degrade to honest `dry_run`. No refresh-token rotation handling (Google does not rotate refresh tokens for this flow; a revoked/expired token surfaces as `dry_run`, never as a fake success). Expired-token behavior is covered by adversarial test 8 (stubbed 401 refresh).
- `get_email` (both adapters) reads only D1-ingested tasks / seeded sandbox samples. Live mode explicitly never reads the live mailbox.

**Re-consent requirement:** adding `gmail.readonly` requires the owner to re-run the OAuth flow. The code path already supports it: add the scope string to the `/api/oauth/google/start` scope param, the owner visits the URL, Google shows the new "Read your Gmail messages" permission, consent returns a new code, the callback exchanges it and overwrites `google_refresh_token` in `settings` (upsert — safe). The old token keeps working until replaced; there is no downtime window. **Needs owner approval before any scope change** (per master prompt §5 Phase 1 rule 8) and must not happen before the freeze.

**Polling design (Phase 2 only — not implemented):**

- New table `gmail_sync_state` (migration 0005): `id INTEGER PK`, `history_id TEXT` (Gmail `historyId` cursor), `last_sync_at TEXT`, `last_message_id TEXT`, `status TEXT` (`ok`/`error`/`disconnected`), `error TEXT`, `updated_at TEXT`. Single-row table.
- New endpoint `POST /api/gmail/sync` (admin-gated, same `adminGate` as other admin ops) for manual trigger + a Workers Cron Trigger (`[triggers] crons = ["*/15 * * * *"]`) calling the same sync function via the Worker's `scheduled()` handler (currently the Worker exports only `fetch` — a `scheduled` export must be added).
- Sync algorithm (incremental, History API):
  1. Load `historyId` cursor; if none, do a one-time baseline: `users.messages.list?q=in:inbox&maxResults=25` and store the `historyId` from the response; do **not** import the whole inbox history (cap 25, newest first).
  2. `users.history.list?startHistoryId=<cursor>&historyTypes=messageAdded&maxResults=50`; page with `pageToken` until exhausted or the cap is hit.
  3. For each `messageAdded` id: `users.messages.get?id=<id>&format=metadata` (headers only first) → skip if sender is the owner or the message is already ingested (check `tasks` by a Gmail-message-id idempotency key: `gmail_<messageId>` — the existing `idempotency_key UNIQUE` on `tasks` makes duplicates impossible even under concurrent syncs).
  4. Fetch full body only for candidates that pass a cheap subject/sender pre-filter (skip obvious newsletters via the existing spam rules); store via the existing `insertTask` path with `body` bounded to 8000 chars; run the existing injection analysis at ingest (already wired).
  5. Persist the new `historyId` **only after** all messages in the page are processed (cursor advance = commit point; a crash mid-page replays the page, and idempotency makes the replay safe).
  6. Expired token: refresh fails → set sync status `disconnected`, log a security event, stop; never loop. Next sync retries refresh once.
  7. Rate limits: Gmail quota is 250 units/user/sec; `history.list` costs 2, `messages.get` 5. On HTTP 429/5xx: exponential backoff + jitter (reuse `src/lib/security/retry.ts`), max 3 attempts, then mark the run `error` and leave the cursor un-advanced. Per-poll cap: max 50 history entries / 25 new messages.
  8. Email stays untrusted input throughout: synced mail goes through the same ingest → injection analysis → quarantine path; polling never changes system instructions, tool permissions, secrets, or execution mode.
- **Rollback plan:** disable the cron trigger (one-line wrangler change + redeploy) and/or set a `gmail_sync_enabled` setting to `0`; the sync state row is inert without the trigger. Deleting the table is not needed; dropping `gmail.readonly` from the OAuth scope requires re-consent to a narrower scope (owner action). Ingest-by-API keeps working with polling off.
- **Deployment risks:** (1) a new OAuth scope is a user-facing consent change — if the owner declines, polling cannot run; (2) History API `startHistoryId` expires (Gmail returns 404 `historyId expired`) — the design must handle it by re-baselining (documented above); (3) a cron trigger adds a new failure surface (a stuck sync must not block the Worker — sync runs in its own invocation with a 25 s internal deadline); (4) first sync could import up to 25 emails at once — the cap bounds it, but the owner should expect a burst of tasks on first run.

### B. Autonomy — PARTIAL, ceiling is deliberate

Verified working today (`src/lib/agent/classifier.ts`, `extractor.ts`, `planner.ts`, `src/index.ts` agent-run):

- Meeting request identification: yes (rules ≥0.85, Gemini second).
- Deadline identification: yes (category `deadline`).
- Follow-up request identification: yes as a *category* only (`follow_up`) — no follow-up record or action (G-08).
- Email needing a reply: yes — any non-informational category plans `gmail.create_draft`.
- Email needing no action: yes — `informational` plans zero tools; `spam` is quarantined with no action.
- Structured action plan: yes — deterministic planner, allowlist only.
- Calendar availability check: yes — `detect_conflicts` before create (manager materializes conflict-check first).
- Avoiding conflicts: yes — create is `blocked` on overlap, in both adapters.
- Preparing a reply draft: yes, but the draft body is a generic template (G-20).
- Persisting status and history: yes — tasks, transitions, executions, verifications, audit chain.

Workflow continuity without side effects: agent-run (classify → extract → plan) is fully automatic and side-effect-free; the only hard stop is the human approval before execute. That stop is deliberate and is what earns the Guardrails bonus — removing it would trade Autonomy points for safety-bonus eligibility. The remaining autonomy drag is the fallback extractor (G-13) and the three silent-wrong-answer bugs (G-03, G-04, G-05/G-06).

### C. Follow-up Management — MISSING (G-08), Phase 2

Verified absent: no table, endpoint, or dashboard element. Only the classifier category and the draft template line.

**Design (Phase 2 only):** new table `follow_ups` (migration 0006): `id TEXT PK`, `task_id TEXT NOT NULL` (FK to the source task), `title TEXT`, `due_date TEXT` (YYYY-MM-DD, nullable), `status TEXT` (`pending`/`done`/`snoozed`/`cancelled`), `snoozed_until TEXT`, `created_at`, `updated_at`; `UNIQUE(task_id, title)` to prevent duplicates; index on `(status, due_date)`. Creation: when agent-run classifies `follow_up` (or a deadline) and the plan is approved, the manager creates one follow-up row linked to the task (idempotent on `task_id`+title). Endpoints: `GET /api/follow-ups?status=pending` (read), `POST /api/follow-ups/:id/complete|snooze|cancel` (admin-gated, same `adminGate`). Dashboard: a "Follow-up" queue section fed by the new endpoint (same live-data rule). Reminders: follow-ups due today appear in the Daily Digest (D); no push/email is ever sent automatically — the digest is read on the dashboard only. Rollback: drop the creation call from the manager (follow-up rows become inert); the table can stay.

### D. Daily Digest — MISSING (G-09), Phase 2, owner decision required

Verified absent. Fit assessment: the brief asks for it, but it is a *read* feature — it adds Usefulness only if the owner actually opens the dashboard daily. It must not send email/push (no external messaging without approval), so it is a dashboard section + one read endpoint, not a delivery mechanism.

**Design (Phase 2 only):** `GET /api/digest?date=YYYY-MM-DD` (read, unauthenticated like other reads — it returns only the same operational data the dashboard already shows): important emails (tasks with status `needs_clarification` or `needs_approval` + today's new tasks), today's meetings (live/sandbox `get_calendar_events` for the Asia/Makassar day), upcoming deadlines (tasks in category `deadline` with an extracted date in the next 7 days), pending follow-ups (from C), emails needing action (planned tasks without approval), schedule conflicts (tasks whose execution was `blocked` by conflict). Every line cites its source task/event id; nothing is generated beyond grouping and counting — no invented facts. Timezone: Asia/Makassar throughout (`localDateOf`, env `TIMEZONE`). Rollback: remove the endpoint + dashboard section; no table needed (it is a view over existing tables).

### E. Deterministic Extraction — PARTIAL, with three silent-wrong-answer bugs

Probe: `/tmp/probe-dates.mjs` against `src/lib/agent/dates.ts` + `src/lib/agent/extractor.ts` (no Gemini key → deterministic fallback; reference email date Sat 2026-11-28). Full matrix:

**Dates — PASS:** ISO `2026-11-29`; `besok`/`lusa`/`hari ini`; `dalam 3 hari` / `in 3 days`; `Senin depan` / `next Monday`; invalid ISO `2026-02-30` → `invalid_date` flag (never a fake date).

**Dates — FAIL (returns null, asks clarification — safe):** `29 November 2026`, `29 Nov 2026`, `November 29, 2026`, `29/11/2026`, `29-11-2026`, `29.11.2026`, `11/29/2026`, `1 Desember`, `Dec 5`, bare `Senin` / `Monday` (only `Senin depan` / `next Monday` work). Natural-language fake date `30 Februari 2026` returns null with *no* flag (the `invalid_date` signal exists only for the ISO form) — the extractor still clarifies via `missing_date`, so it is safe but mislabeled.

**Dates — WRONG (silent confident answer):** `minggu depan` → `2026-11-29` (G-03).

**Times — PASS:** `10:00`, `10.00`, `pukul 10.30`, ranges `10:00-11:00` / `10.00-11.00` / `10:00 sampai 11:00` / `10:00 s/d 11:00` / `10:00 to 11:30` (duration computed), single-time conflicts flagged (`meeting 10:00 dan 14:00` → `conflicting_times`), durations `selama 2 jam` / `90 menit` / `durasi 90 menit`, `25:00` correctly rejected (no time).

**Times — FAIL (safe, asks clarification):** `jam 10`, `pukul 10`, `10 pagi`, `10am` / `10 AM`, `jam 10 pagi` (all return no time → `missing_time`).

**Times — WRONG:** two distinct ranges silently take the first (G-04); invalid minutes accepted with `needs_clarification: false` (G-05); decimal duration `1.5 jam` → 300 min (G-06); timezone suffix ignored (G-11).

**Consistency Gemini vs fallback:** Gemini output is schema-validated (`ExtractionSchema` in `src/lib/agent/schemas.ts` — real-date and `HH:MM` checks); the deterministic fallback is **not** passed through that schema (`extractFacts` returns it directly). That asymmetry is the root cause of G-05. Both paths go through `normalizeExtraction` (duration clamp ≤1440, duration-only flags dropped).

### F. Security & Reliability — STRONG, with two cheap hardening items

Verified (see §1 for evidence): ADMIN_TOKEN enforcement (mode-aware, G-01 open only because the token is unset — owner action), bounded retry, idempotency (atomic claim via UNIQUE PK; duplicates reconcile by read-back), recovery (read-back only), independent read-back verification, audit hash chain (tamper-evident, correctly labeled), kill switch (two scopes, mid-run blocking verified live in the readiness audit), injection defense, secret redaction, Zod validation of all tool arguments, single execution manager with no write bypass, unauthenticated reads expose no secrets and no email bodies.

**Gaps in this area:** G-07 (no ingest rate limit / request-size cap), G-17 (legacy `/verify` fallback), G-18 (absent `Origin` allowed), G-19 (audit seq single retry). All Low/Medium, all Phase 1-cheap except none is architectural. OAuth token refresh: verified sound (10 s timeout, null on failure → honest `dry_run`); one note — a revoked refresh token is only discovered lazily at the next live execution, there is no proactive token-health check. Recommend a `GET /api/oauth/google/status` read endpoint in Phase 2 (reports connected/disconnected + last refresh outcome, never the token) — cheap, but it is a new endpoint, so Phase 2 or a careful Phase 1 addition.

### G. Dashboard — HONEST, with three missing sections

Verified present from real backend data: 6 metric cards (`/api/metrics`), 10-stage agent pipeline (state-derived, never animated ahead), task table + detail panel (pipeline, trace, approval, recovery), approval card, security events, kill-switch panel (2 scopes + auth posture), audit log table + chain verify, reliability chart (computed from live API data), operator console (ingest / agent-run / classic flow / execute).

Verified missing (G-12): upcoming meetings (no `get_calendar_events` call anywhere in `public/index.html`), inbox activity / new-email detection (nothing to detect — no polling), follow-up queue (no data source), daily digest (no data source). Nothing on the dashboard is fake or misleading — the missing items are absent, not fabricated. The one labeling wart is G-14 (`tasks.received` = total, labeled "Tasks diterima").

## 4. Phase 1 — Pre-submission hardening (safe, small, tested)

Order matters. All items are inside the freeze window, need no new OAuth scope, no architecture change, no redesign. Each item ships with tests; the suite must stay 86/86 + new tests, `tsc` clean, then a sandbox redeploy + live sandbox E2E + push (push needs owner approval per the master prompt).

| # | Item | Gaps | Approx. size | Needs owner approval? |
|---|---|---|---|---|
| 1.1 | **Set `ADMIN_TOKEN`** (owner action, not code): `wrangler secret put ADMIN_TOKEN` + redeploy + verify the dashboard warning clears and an unauthenticated admin call returns 401. | G-01 | 1 command | **Yes — owner types the token himself; never in chat.** Reminder already scheduled 29 Nov 09:00 WITA. |
| 1.2 | **Fix `minggu depan`** — check vague phrases (`minggu depan`, `next week`) *before* the weekday loop in `resolveRelativeDate`, so they flag instead of resolving to a Sunday. Add unit tests. | G-03 | ~10 lines + tests | No (code fix, verified by tests). |
| 1.3 | **Fix two-range conflict** — in `resolveTimeAndDuration`, if two distinct ranges appear, return `conflicting_times` (same as the single-time path). Add unit tests. | G-04 | ~10 lines + tests | No. |
| 1.4 | **Validate the deterministic fallback** — run the fallback extraction through `ExtractionSchema` (or at least the time/date validators) in `extractFacts`, so `"10:60"` becomes a clarification instead of a READY plan. Add unit tests. | G-05 | ~5 lines + tests | No. |
| 1.5 | **Fix decimal durations** — parse `1.5 jam` as 90 min (decimal-aware duration regex). Add unit tests. | G-06 | ~5 lines + tests | No. |
| 1.6 | **Ingest hardening** — per-IP rate limit (in-memory window is enough for a Worker demo; or a D1-backed counter) + `Content-Length` / body-size guard on `POST /api/ingest` (reject > 64 KB before `req.json()`). Add tests. | G-07 | ~30 lines + tests | No. |
| 1.7 | **Rename the misleading metric** — `metrics.tasks.received` → keep the field for compatibility but label the dashboard card "Total task" (or add `tasks.total` as the displayed field; it already exists). | G-14 | ~2 lines | No. |
| 1.8 | **Remove or gate the legacy `/verify` fallback** — require Phase 3 verification records; if none exist, return `not_verified` instead of marking `verified` from a bare `executed` audit row. Add a test. | G-17 | ~10 lines + test | No. |
| 1.9 | **Docs refresh** — update README / AGENT.md / docs/AUDIT.md / docs/DEMO.md / docs/SUBMISSION.md with this audit's findings, the new test count, and the Phase 1 fixes; confirm the DEMO.md sample slot is still free in the sandbox calendar on the recording day. | — | docs only | No (docs), but the video URL paste needs the owner. |
| 1.10 | **Final verification** — full suite + `tsc` + live sandbox E2E (ingest → agent-run → approve → execute → verify) + adversarial re-run of the three fixed bugs live. Then push. | — | verification | **Yes — push needs owner approval.** |

Out of Phase 1 scope (explicitly): any new OAuth scope, polling, follow-ups, digest, redesign, architecture change, `ADMIN_TOKEN` value itself.

## 5. Phase 2 — Post-submission autonomy upgrade (after the freeze / after submit)

Each feature ships with its own migration, tests, docs, and rollback plan (per the master prompt). Order by value:

| # | Feature | Gaps | Migration | Rollback |
|---|---|---|---|---|
| 2.1 | Gmail inbox polling (History API, §3A) | G-02 | 0005 `gmail_sync_state` + cron trigger + `scheduled()` export | Disable trigger / `gmail_sync_enabled=0`; ingest-by-API unaffected. **Needs owner approval: new OAuth scope + re-consent.** |
| 2.2 | Follow-up management (§3C) | G-08, G-10 (part) | 0006 `follow_ups` | Remove the creation call; rows inert. |
| 2.3 | Deterministic extraction expansion: explicit ID/EN dates (`29 November 2026`, `29/11/2026`), bare hours (`jam 10`, `10am`), bare weekdays (`Senin` → next occurrence), timezone mentions (`WIB`/`WITA` → convert to Asia/Makassar) | G-13, G-11 | none (parser only) | Revert parser change; Gemini path unaffected. |
| 2.4 | Daily digest endpoint + dashboard section (§3D) | G-09, G-12 (part) | none (view over existing tables) | Remove endpoint + section. **Needs owner decision: is the digest in scope?** |
| 2.5 | Upcoming-meetings dashboard section (read `get_calendar_events` for today/tomorrow) + inbox-activity indicator once polling exists | G-12 | none | Remove section. |
| 2.6 | Deadline tracking: persist extracted due dates, surface upcoming deadlines in the digest/dashboard | G-10 | extend `follow_ups` or a `deadlines` view | Same as 2.2. |
| 2.7 | OAuth token-health endpoint (`GET /api/oauth/google/status`, no token exposed) + proactive refresh check | §3F note | none | Remove endpoint. |
| 2.8 | External audit anchoring (daily chain hash to WORM storage / timestamp service) if immutability is ever claimed; role-based approval (approver ≠ requester) for multi-user use | G-21, §3F | new table for anchors (if built) | Anchoring is additive; can be dropped without affecting the chain. |
| 2.9 | Cleanup: delete dead `executePlan` (G-15), tighten `executeActions` approval default (G-16), require `Origin` on admin POSTs (G-18), retry the audit seq insert more than once (G-19), compose real reply drafts from context (G-20) | G-15–G-20 | none | Each is a small revertible change. |

## 6. Score estimates (five Agentware criteria, evidence-based)

Same scale as `docs/AUDIT.md` (Autonomy 30 / Usefulness 25 / Reliability 20 / Engineering 15 / Demo 10). No assumed scores — each number cites this audit's evidence.

| Dimension | Score | Evidence |
|---|---|---|
| Autonomy | **22/30** | Full pipeline runs without hand-holding between steps (agent-run → approve → execute → verify, LIVE VERIFIED in prior audits); the approval gate is deliberate and caps autonomous completion; the fallback extractor fails the most natural Indonesian phrasing (probe §3E), so without Gemini the agent clarifies instead of completing. Phase 1 fixes (+0, they remove wrong answers, not add autonomy); Phase 2 polling would be the real mover (+2–3). |
| Usefulness | **19/25** | Real Gmail drafts + real Calendar events against the live Google account (LIVE VERIFIED Phase 3); conflict blocking prevents double-booking; idempotent execution. Deductions: no inbox discovery (G-02), no follow-ups (G-08), no digest (G-09), no upcoming-meetings view (G-12), generic draft body (G-20). Phase 2 polling + follow-ups would be +3–4. |
| Reliability | **18/20** | 86/86 tests (UNIT TEST, re-run this audit), bounded retries, idempotency, reconciliation, independent verification, kill switch, audit chain (LIVE VERIFIED: checked 119, issues []). Deductions: the three silent-wrong-answer extractor bugs (G-03, G-04, G-05/G-06) and no ingest rate limiting (G-07). Phase 1 fixes would justify 19/20. |
| Engineering | **14/15** | Clean module boundaries, Zod on every tool boundary, 4 migrations, honest docs (provenance note, known limitations), zero external dashboard deps, `tsc` clean. Deduction: dead legacy executor (G-15) + the README test counts needed manual correction twice before (now 86/86, verified against the remote README this audit). |
| Demo | **8/10** | Polished dark-first dashboard with a real 10-stage pipeline; `docs/DEMO.md` is a filmable ≤3:00 single-take script; the approval click is honestly framed as the designed human gate. Deductions: the video does not exist yet (owner records it) and the demo shows a manual ingest, not inbox discovery. |
| **Total** | **≈ 81/100** | Unchanged from `docs/AUDIT.md` — this audit's new findings are already inside the previous deductions (the extractor bugs sit inside Reliability/Autonomy, polling inside Usefulness/Autonomy). Phase 1 hardening: ~82/100. Phase 2 (polling + follow-ups + digest): ~86–88/100 (estimate only, to be re-scored after implementation). |

Safety bonuses (all four still VERIFIED, same evidence as `docs/AUDIT.md` §3, re-confirmed live where checkable): Guardrails (allowlist, default-deny policy, injection quarantine, no `gmail.send`); Live Monitoring (`/api/metrics` + dashboard on live data only); Kill Switch (two D1 scopes; live GET shows both NONAKTIF with last-change metadata); Audit Trail (SHA-256 chain, live `verified_with_legacy`, 119 checked, 0 issues). Nothing in Phase 1 or Phase 2 trades safety for autonomy: approval stays mandatory for every write, `gmail.send` is never added, polling input goes through the same untrusted-input path.

## 7. Remaining risks

1. **Gemini nondeterminism is contained, not eliminated.** Schema validation + deterministic fallback + `normalizeExtraction` bound it, but a wrong-but-valid Gemini extraction (e.g. a plausible wrong date) can still reach READY. Mitigation in place: verification catches wrong *executions*, not wrong *plans* — the human approval is the backstop.
2. **The demo depends on a free sandbox slot.** `docs/DEMO.md` assumes 15:00–16:00 is free on the recording day; sandbox events accumulate from testing (live D1 already has 25 tasks). If the slot is taken, the on-camera fallback (re-ingest another hour) is documented — but it costs demo time.
3. **Live Google writes are one approval away from real side effects.** The Worker is in sandbox now; switching to live is a config change, and the OAuth token in D1 is live. A mistaken live-mode deploy with a test email would create a real event/draft. Mitigation: the deploy script defaults to sandbox; the Phase 1 checklist should re-verify the mode after every deploy.
4. **Polling (Phase 2) adds a consent and quota surface.** New scope, History API cursor expiry, and a cron trigger are all new failure modes; the design in §3A bounds each, but none of it is tested yet.
5. **Single-operator auth model.** One shared `ADMIN_TOKEN` for all admin ops; no per-user identity, no role separation. Acceptable for a solo hackathon demo; not a multi-user design.

## 8. Unfinished features

- Gmail inbox polling (G-02) — designed, not built.
- Follow-up management (G-08) — designed, not built.
- Daily digest (G-09) — designed, not built; needs an owner scope decision.
- Deadline tracking beyond a draft (G-10) — not built.
- Upcoming-meetings dashboard section (G-12) — not built.
- Deterministic extraction: explicit dates, bare hours, bare weekdays, timezone mentions (G-13, G-11) — not built.
- Demo video (owner records) and `ADMIN_TOKEN` setup (owner action) — open, tracked in `docs/SUBMISSION.md`.
- Brand name confirmation ("INBOX SENTINEL" vs "InboxPilot") — open, owner decision.
- Old repo `fhria5/inbox-sentinel` deletion — owner action.

## 9. Before / after

| Area | Before (now) | After Phase 1 | After Phase 2 |
|---|---|---|---|
| Inbox discovery | Manual ingest only | Unchanged | Automatic polling, incremental, deduplicated |
| `"minggu depan"` | Silently schedules next Sunday | Flags as vague / asks | Same as Phase 1 |
| Two time ranges | Silently takes the first | `conflicting_times` flag | Same as Phase 1 |
| `"10:60"` / `"1.5 jam"` | READY-able / 300-min duration | Clarification / 90 min | Same as Phase 1 |
| Ingest abuse | No rate limit, no size cap | Rate-limited + 64 KB cap | Same as Phase 1 |
| `ADMIN_TOKEN` | Unset; sandbox admin unprotected-but-flagged | Set; admin calls require the token (401 otherwise) | Same as Phase 1 |
| Follow-ups / digest / meetings view | Absent | Absent | Built, tested, documented |
| Fallback extraction coverage | HH:MM + relative dates only | Same coverage, no silent wrong answers | Explicit dates, bare hours, weekdays, timezones |
| Scores (estimate) | ~81/100 | ~82/100 | ~86–88/100 |

## 10. Test classification

- **UNIT TEST:** `npm test` 86/86 pass, `tsc --noEmit` clean — re-run in this audit (28 Nov ~15:22 WITA). No keys needed.
- **INTEGRATION TEST:** the suite's execution/security/adversarial files run the real manager, registry, adapters (sandbox D1 via Miniflare/`wrangler dev` fakes) and the real policy/injection code — 86/86 includes those.
- **SANDBOX VERIFIED:** Worker in sandbox mode (live GET `/api/execution/mode`); dashboard, metrics, audit-verify, and kill-switch state read live this audit. The full ingest → agent-run → approve → execute → verify flow was verified live in sandbox in the prior audits (Phases 3–5.1 and the readiness audit); it was **not** re-run in this audit (audit-only scope: GET checks only).
- **LIVE VERIFIED (real Google):** OAuth connected + real Calendar event + real Gmail draft, both read-back VERIFIED — Phase 3, not re-tested in this audit (would require a live-mode deploy and real side effects; out of scope for an audit-only task).
- **NOT VERIFIED:** Gmail polling (does not exist), follow-ups (do not exist), digest (does not exist), the three extractor bugs' fixes (not yet implemented — this audit only proves the bugs exist via the probe), token-health behaviour under a *really* revoked refresh token (tested only with a stubbed 401 in the suite; the real token was deliberately not revoked).

## 11. Approval gates (what needs the user before starting)

| Item | Needs owner approval? | Why |
|---|---|---|
| Phase 1 code fixes (1.2–1.8) + tests + docs refresh | Yes — one approval for the batch | Master prompt: wait for approval after this report before risky changes. These are low-risk, but the prompt requires the gate. |
| Setting `ADMIN_TOKEN` (1.1) | Yes — owner types the token himself | Secret handling; never in chat. |
| Any live-mode deploy or live E2E re-run | Yes | Real Google side effects. |
| Any push to GitHub | Yes | Master prompt §7. |
| Adding the `gmail.readonly` OAuth scope + re-consent (Phase 2.1) | Yes | New user-facing Google permission. |
| Building the Daily Digest (Phase 2.4) | Yes — scope decision | Value unproven; owner decides if it is in scope for the track. |
| Brand rename (if any) | Yes | Owner decision, already open. |
| Deleting the old `fhria5/inbox-sentinel` repo | Yes — owner only | Only the owner can delete a repo. |

**Status: audit complete. Awaiting approval to start Phase 1.**
