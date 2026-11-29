# InboxPilot — autonomous email agent (Cloudflare-only)

Email agent that reads an inbox, extracts meeting/deadline requests, checks
calendar conflicts, creates calendar events, and prepares **draft** replies —
without ever sending email automatically.

> **Provenance (honest note for judges).** This is a fresh, in-window
> reimplementation of the earlier inbox-agent design (the pre-kickoff
> Inbox Sentinel project), written from scratch during
> the Agentware 72-hour window (kickoff 28 Nov 2026 02:00 WITA, freeze 1 Dec
> 2026 02:00 WITA). The design was reused; every source file in this repo was
> newly written in the window. The earlier Inbox Sentinel project
> (pre-kickoff) is a separate codebase and is not this submission.

## Architecture

- **Cloudflare Workers** — backend + API (`src/index.ts`)
- **Workers Static Assets** — dashboard (`public/`, embedded fallback in `src/dashboard.ts`)
- **Cloudflare D1** — persistent state (`migrations/0001_init.sql`, `0002_agent_core.sql`)
- **Cloudflare Secrets** — Gemini key + Google OAuth (`wrangler secret put`, never committed)
- **Gemini API** — reasoning (`gemini-3.5-flash-lite` default, overridable via `GEMINI_MODEL`)
- **No** VPS, Docker, Debian server, local Python in production, local SQLite,
  local LLM, always-on process, or ASUS VivoPC dependency.

## The 12 components

1. Email ingestion API — `POST /api/ingest` (idempotency key; email treated as untrusted input)
2. Structured AI extraction — `POST /api/tasks/:id/extract` (Gemini, schema-validated, max 2 retries, 10 s timeout)
3. Autonomous planner — `POST /api/tasks/:id/plan` (deterministic, allowlist only)
4. Safety & policy engine — `src/lib/safety.ts` (allowlist, injection detection, extraction/plan validation)
5. Controlled tool executor — `POST /api/tasks/:id/execute` (Phase 3
   execution manager: registry → validation → idempotency → execute →
   independent verification; `gmail.send` deliberately does not exist)
6. Calendar conflict checker — `calendar.check_conflict` (FreeBusy API when a token exists, dry-run otherwise)
7. Calendar event creation — `calendar.create_event` (blocked on conflict)
8. Email draft creation — `gmail.create_draft` (drafts only, never sends in MVP)
9. Independent action verifier — `POST /api/tasks/:id/verify` (dry-run is reported "not verified", never "completed")
10. Persistent task state — D1; Phase 1: received → extracted → planned → awaiting_approval → executed → verified | blocked | failed; Phase 2: RECEIVED → CLASSIFYING → EXTRACTING → PLANNING → READY | NEEDS_CLARIFICATION | FAILED
11. Audit logging — `GET /api/audit` (every action recorded)
12. Dashboard monitoring — `/` (tasks, audit, kill switch, Agent Core card, end-to-end test flow)

Execution rules: kill switch in D1 (`POST /api/admin/kill-switch`), idempotency
key on ingest, approval required for sensitive actions, bounded retries,
verification of every side effect.

## Agent Core (built in)

- **Modules**: `src/lib/agent/` — Zod schemas, 7-category classifier
  (meeting_request, deadline, follow_up, action_required, informational, spam,
  unknown; deterministic rules first, Gemini second, deterministic fallback),
  extractor (relative dates from the email timestamp + `TIMEZONE=Asia/Makassar`,
  English + Indonesian; vague dates return ambiguity flags, never a guessed
  date), context manager (capped 2000 chars), deterministic structured planner,
  state machine, D1 repository, Gemini adapter v2 (JSON-only, 2 attempts, 10 s
  timeout, 8192-char cap).
- **Endpoints**: `POST /api/tasks/:id/agent-run` (classify → extract → plan;
  idempotent, `force:true` to rerun; kill switch returns 503; **no
  calendar/email side effects**) and `GET /api/tasks/:id/transitions`.
  Every transition is stored in `task_transitions` and audited.
- **Tests**: 112/112 pass (`npm test`) — 8 Phase 1 unit tests + 12 Agent Core
  acceptance cases (normal meeting, deadline, relative dates, ambiguous date,
  missing duration, prompt injection, invalid Gemini JSON, duplicate email,
  Gemini timeout, empty email, oversized email, D1 persistence) + 16 Phase 3
  execution tests (see below) + 10 Phase 1 hardening regression tests (G-03–G-07, G-14, G-17).

## Phase 3 — Tool Execution Engine

All execution goes through one manager (`src/lib/exec/manager.ts`); the
planner never executes anything, and no tool runs without being registered.

- **Tool registry** (`src/lib/exec/registry.ts`) — 8 tools, each declaring
  name, description, input/output Zod schemas, permission level, execution
  mode, timeout, and idempotency requirement. Only registered tools execute;
  `gmail.send` does not exist anywhere. Legacy Phase 1/2 names
  (`calendar.check_conflict`, `calendar.create_event`, `gmail.create_draft`)
  resolve to registry tools through a fixed allowlisted map.
- **Tools**: `get_calendar_events`, `check_availability`, `detect_conflicts`,
  `create_calendar_event`, `get_calendar_event`, `get_email`,
  `create_email_draft`, `get_email_draft`. Event fields: title, description,
  start/end datetime, timezone, attendees, external_event_id,
  idempotency_key. Draft fields: recipient, subject, body, source_email_id,
  idempotency_key.
- **Sandbox adapters first** (`src/lib/exec/adapters.ts`) — D1-backed
  `sandbox_calendar_events` / `sandbox_email_drafts` / `sandbox_emails`
  (seeded with 2 sample events + 2 sample emails). Execution mode comes only
  from server-side config (`EXECUTION_MODE=sandbox|live`, default `sandbox`);
  email content can never choose it. Live adapters use Google Calendar +
  Gmail via the Phase 1 OAuth refresh token; without a token, live mode
  degrades to an honest dry-run. Sandbox and live data never mix.
- **Execution manager** — approved plan → materialize concrete actions →
  registry check → Zod arg validation → permission check → idempotency
  claim → execute in order (bounded retries, per-tool timeout) → record
  every result → independent verification → update task state. Stops on
  critical failure; remaining steps are skipped (partial execution tracked).
- **Idempotency** (`src/lib/exec/idempotency.ts`) — stable keys derived from
  task + action identity (`idem_<hash>`); atomic claim via the UNIQUE
  PRIMARY KEY on `idempotency_records`. Duplicates reconcile the stored
  record instead of re-executing; after a timeout the manager reconciles
  (sandbox: look up by key) before any retry, and never blindly retries a
  write in live mode.
- **Verification** (`src/lib/exec/verifier.ts`) — independent read-back by
  real ID: calendar events confirm title/start/end/timezone; drafts confirm
  recipient/subject/body. Result is `VERIFIED`, `FAILED`, or `UNVERIFIED`;
  only `VERIFIED` is reported as completed.
- **Database** (`migrations/0003_execution_tools.sql`) — `tool_executions`,
  `idempotency_records`, `verification_results`, `execution_errors`,
  `sandbox_calendar_events`, `sandbox_email_drafts`, `sandbox_emails`;
  indexes on `task_id`, `idempotency_key`, `execution_status`.
- **Endpoints**: `GET /api/tools` (registry listing), `GET /api/execution/mode`,
  `GET /api/tasks/:id/executions` (executions + verifications per task).
  `POST /api/tasks/:id/execute` now runs the manager (Phase 1 and Phase 2
  plans both supported); `POST /api/tasks/:id/verify` reads Phase 3
  verification records when present.
- **Tests**: 16 execution tests covering calendar creation, conflict,
  duplicate prevention, invalid date, invalid duration, draft creation,
  draft verification, verification failure, tool timeout, unknown-tool
  rejection, concurrent duplicates, partial failure, unverified handling,
  sandbox/live isolation, and the full ingest → agent-run → approve →
  execute → verify flow.

## Phase 4 — Security & Reliability Engine

Built on Phases 1–3; nothing was rewritten. All 36 earlier tests still pass (96 total after Phase 1 hardening),
plus 18 new security tests (`test/security.test.mjs`).

### 1. Prompt-injection defense (`src/lib/security/injection.ts`)
Email bodies, subjects, quoted text and attachments are untrusted data. They
can never modify system instructions, tool permissions, secrets, or the
execution mode. Detection combines input normalization (NFKC + zero-width /
escape stripping) with structural signals — imperative lines, role/authority
claims, secret-extraction patterns, tool-use requests, exfiltration URLs —
and weighted scoring (threshold ≥ 3 = high). HIGH severity quarantines the
task at agent-run (`NEEDS_CLARIFICATION` + `security_quarantine` flag, no
tools); ingestion is never blocked. Gemini prompts wrap the body in
`--- BEGIN/END UNTRUSTED EMAIL BODY ---` delimiters with an explicit
"data only" instruction. Security events are logged to `security_events`.

### 2. Policy engine (`src/lib/security/policy.ts`)
Deterministic, server-side, evaluated inside the Phase 3 manager immediately
before every step — no step executes without a policy decision.

| Tool / action | Permission | Mode | Approval | Result |
|---|---|---|---|---|
| `get_calendar_events`, `check_availability`, `detect_conflicts`, `get_calendar_event`, `get_email`, `get_email_draft` | read | sandbox / live | no | ALLOWED |
| `create_calendar_event`, `create_email_draft` | external_write | sandbox / live | valid, unexpired, one-time | ALLOWED |
| `create_calendar_event`, `create_email_draft` | external_write | sandbox / live | missing / expired / changed payload | NEEDS_APPROVAL (blocked) |
| any write | any | any | — | DENIED while a kill switch is active |
| unknown tool (e.g. `gmail.send`, `shell.exec`) | unknown | any | — | DENIED (default deny) |

### 3. Human approval (`src/lib/security/approval.ts`)
Approval requests (`approval_requests` table) bind a task + action + payload
hash (SHA-256 of `plan_json + '|' + extraction_json`). TTL 24 h (override
via `expires_in_seconds` in the approve body), one-time use (marked `used`
before execution), and payload-integrity verification: if the plan or
extraction changes after approval, execution is refused with
`payload changed after approval` and a new approval is required. Email
content can never approve its own actions — approval is a separate
human-facing HTTP call. Endpoints: `POST /api/tasks/:id/approve` (also
approves an existing pending request by `approval_request_id`),
`POST /api/tasks/:id/approval-requests`, `GET /api/tasks/:id/approval`,
`POST /api/tasks/:id/reject`. The legacy `approvals` table is still written
for backward compatibility. State-changing POSTs check the `Origin` header
when present (same-origin dashboard fetch; mismatched origin → 403, absent
Origin — curl/tests — allowed). This is a browser-client mitigation, not a
substitute for authentication.

### 4. Kill switch (`src/lib/security/killswitch.ts`)
Two scopes, state in D1 (survives Worker restarts):
- **account** — blocks ingest and agent-run (new task execution stops).
- **execution** — blocks new side effects; re-checked immediately before
  every write step (a switch flipped mid-run blocks the *next* step).
The legacy `settings.kill_switch` key is the execution scope and is kept in
sync. Activation pauses tasks in `planned`/`awaiting_approval`
(status → `blocked`, prior status saved in a `recovery_records` entry);
deactivation restores them. Activation/deactivation are audited.
`POST /api/admin/kill-switch` requires `ADMIN_TOKEN` (Worker secret,
`Authorization: Bearer` or `X-Admin-Token`) — 401 otherwise. Phase 5.2
is fail closed: without a configured token every admin operation is
refused, in every execution mode. A completed external side effect cannot
be reversed.

### 5. Recovery engine (`src/lib/security/recovery.ts`)
On workflow restart: retrieves task state, execution records, and
idempotency records; reconciles uncertain writes by reading the external
resource back (calendar event / gmail draft) — never by re-executing the
write. A write that landed is marked `succeeded`; one that did not land is
marked `failed` and `UNVERIFIED`. Non-idempotent operations are never
repeated blindly. Recovery records are persisted. Endpoints:
`GET /api/tasks/:id/recovery` (analysis) and `POST /api/tasks/:id/recover`
(run + persist). Task status is left unchanged — a human decides the next
step from the report.

### 6. Retry and timeout (`src/lib/security/retry.ts`)
Max 3 attempts per step (initial + 2 retries), exponential backoff with
jitter (base 100 ms, cap 2 s), overall execution deadline 25 s (default).
Only transient failures are retried: `timeout`, `upstream_error`,
`rate_limited`. Never retried: validation, permission/policy denial,
conflict, not-found, unknown tool, dry-run, and unknown codes (fail closed,
except a clear transport-failure message). Uncertain writes are reconciled
before any retry.

### 7. Audit integrity (`src/lib/security/audit-chain.ts`, `src/lib/db.ts`)
Tamper-evident chain on the existing `audit_log` table (extended with
`seq, actor, event_type, decision, result, previous_hash, event_hash` —
no duplicate table). Each event is SHA-256 over a canonical JSON
serialization of the event plus the previous row's hash (`GENESIS` for the
first). `GET /api/audit/verify` reports `verified`, `checked`,
`legacy_count` (pre-Phase-4 rows with NULL seq, counted not verified), and
`issues` (`hash_mismatch`, `missing_sequence`, `broken_link`). This is
application-level tamper evidence, not absolute immutability — that would
require an independent external anchor, which this system does not have.
`src/lib/security/redact.ts` redacts API keys (`AIza…`, `sk-…`), Google
client secrets (`GOCSPX-…`), refresh tokens (`1//…`), access tokens
(`ya29.…`), Bearer tokens, and named `key=value` secrets on every audit and
security-event path; details are truncated to 500 chars.

### 8. Reliability monitor (`src/lib/security/monitor.ts`)
`GET /api/metrics` — tasks completed/failed/blocked, actions
completed/failed/timeout/skipped/blocked, unverified actions, retries,
security rejections, pending approvals, workflow errors, kill-switch state,
security-event count, audit event/legacy counts. Counters live in
`agent_health`. No sensitive data is exposed. `GET /api/health` stays
minimal. The dashboard has a Phase 4 card (metrics, audit-chain verify,
security events, approval/recovery lookup) and an admin-token field
(memory only, never persisted).

### Database (`migrations/0004_security_reliability.sql`)
`approval_requests`, `security_events`, `kill_switch_state`,
`recovery_records`, `agent_health`, plus `ALTER TABLE audit_log ADD COLUMN`
for the chain fields and indexes (`idx_audit_seq` UNIQUE, `idx_audit_event_hash`).
All existing data and migrations are preserved.

### Known limitations (see the delivery report for the full list)
- `executeActions` called directly (not via HTTP) defaults to a trusted
  internal approval context; the HTTP route always supplies the real
  approval state.
- Admin operations are fail closed (Phase 5.2): `ADMIN_TOKEN` must be
  configured as a Worker secret and presented on every sensitive call.
- The audit chain is tamper-evident, not immutable; no external anchoring.
- All read endpoints (`GET /api/tasks`, `/api/audit`, `/api/metrics`,
  …) require `ADMIN_TOKEN` (Phase 5.2); only `/api/health` (minimal)
  and `/api/ingest` (rate-limited intake) stay public.

## Phase 5 — Premium UI Design (InboxPilot Operations Center)

Full dashboard redesign in `public/index.html` (single file, vanilla
HTML/CSS/JS, zero external dependencies — no CDN, no fonts, no libraries).
The embedded fallback in `src/dashboard.ts` is regenerated by
`scripts/embed-dashboard.py` and kept in sync by `test/dashboard.test.mjs`.
Backend, API routes, and all Phase 1–4 behavior are untouched.

### Design system
Dark-first: deep navy `#060a11` / charcoal `#0d1522` surfaces, cyan `#22d3ee`
for AI activity, emerald `#34d399` for verified operations, amber `#fbbf24`
for approval-required states, red/coral `#f87171` for critical security
events. Soft 1px borders, subtle elevation, consistent 14–20px spacing,
system font stack. `color-scheme: dark` + meta tag (no white flash),
`accent-color` cyan, `scrollbar-color` matched. No gradients, no
glassmorphism, no decorative illustration, no fake activity.

### Layout
- **Desktop**: fixed left sidebar (248px, collapsible to a 68px icon rail),
  sticky topbar (system status, kill-switch badge, admin-token field,
  refresh), content max 1240px. Views: Overview, Tasks, Security, Audit
  Log, Operator Console (hash-routed, `#/overview` etc.).
- **Mobile**: hamburger opens a drawer nav with scrim + Esc/back close;
  2-column metric cards; tables collapse to labeled cards via container
  queries; 44px touch targets on coarse pointers; safe-area insets; no
  horizontal scrolling on the page (tables scroll inside their own
  keyboard-focusable `role="region"` wrapper). No bottom navigation — the
  drawer covers navigation better at this information density.

### Components (all render functions in the dashboard script)
1. **SystemStatusIndicator** — health + kill-switch state (`/api/health`,
   `/api/admin/kill-switch`). 2. **MetricCard** — 6 cards from
   `/api/metrics`. 3. **AgentWorkflow** — 10-stage pipeline (below).
4. **ActivityTimeline** — latest 12 audit entries. 5. **TaskTable** —
   semantic table from `/api/tasks`, row click opens detail.
6. **TaskDetailPanel** — native `<dialog>`: facts, pipeline, trace,
   approval, recovery. 7. **ApprovalCard** — latest `approval_requests`
   row + approve/reject (payload-bound, one-time, 24h TTL — Phase 4).
8. **SecurityEventCard** — `/api/security/events`. 9. **KillSwitchPanel** —
   both scopes + admin-token warning + native confirmation dialog.
10. **ExecutionTrace** — `tool_executions` + `verification_results` per
    task. 11. **AuditLogTable** — `/api/audit`, stacked on mobile.
12. **ReliabilityChart** — inline SVG bars: tasks by status + actions by
    outcome (computed from live API data). 13–15. **EmptyState /
    LoadingState / ErrorState** — used by every section.
16. **ConfirmationDialog** — native `<dialog>` with `showModal()`,
    `closedby="any"` (+ pointer fallback), `form method="dialog"` semantics;
    replaces all `window.confirm`/`window.alert`. Admin token stays
    memory-only (no localStorage/sessionStorage).

### Pipeline stage → backend state (honest mapping, in code comments)
1. EMAIL INGESTION — task row exists. 2. CLASSIFICATION — transitions
   contain CLASSIFYING or `classification_json`. 3. TASK EXTRACTION —
   transitions contain EXTRACTING or `extraction_json`. 4. CONTEXT
   RETRIEVAL — `context_json` present. 5. AUTONOMOUS PLANNING —
   transitions contain PLANNING or `plan_json` (attention state when
   quarantined). 6. POLICY CHECK — plan stored and status reached
   planned/awaiting_approval/executed/verified/blocked. 7. APPROVAL IF
   REQUIRED — latest approval request (pending/approved/rejected/expired);
   "not required" when the plan has only read tools. 8. TOOL EXECUTION —
   `tool_executions` rows. 9. INDEPENDENT VERIFICATION —
   `verification_results` (VERIFIED/FAILED/UNVERIFIED). 10. COMPLETION —
   `task.status === 'verified'`. A stage never renders as done before the
   backend reaches it.

### Data rules
Production dashboard uses **only** live API data. No sample data, no fake
metrics, no simulated runs anywhere in the markup or script (enforced by
`test/dashboard.test.mjs`, which also bans external resources and checks
the embedded copy stays in sync). Realistic data appears only in automated
tests, never in production.

### Tests & viewport verification
- `npm test`: **112/112 pass** (8 unit + 12 Agent Core + 16 execution + 24 adversarial + 13 audit/Phase 5.1 + 32 security incl. 7 Phase 5.2 fail-closed auth tests + 6 Phase 5.3 B2 log-sampling tests + 7 dashboard),
  `tsc --noEmit` clean.
- Playwright (Chromium) against local `wrangler dev` with real D1 data:
  **desktop 1440×900** — no horizontal overflow, metrics render real
  numbers, 10 pipeline stages, task detail dialog shows 10 stages, kill
  switch panel 2 scopes, 0 console errors, 0 failed requests.
  **mobile 390×844** — no overflow, 2-column metrics, stacked task cards,
  drawer nav works, smallest visible button 44px, 0 console errors.
- Two real defects found by the viewport checks and fixed: (a) the stacked
  table `<caption>` collapsed into a narrow vertical strip on mobile —
  now full-width; (b) a missing favicon caused a console 404 — now an
  inline data-URI icon (no request). One copy wart fixed: "Plan: Plan:"
  double prefix in the task detail dialog.
- Known limitation: the live dashboard could not be driven in a headless
  browser from this sandbox (the egress proxy rejects Chromium's tunnel);
  live verification is via API + HTML fetch (200, mode sandbox) and the
  identical deployed code was exercised in the browser locally. The
  earlier flaky nav-click timeouts in the harness occurred only on cold
  `wrangler dev` starts; geometry was verified correct and clicks pass on
  warm runs — not a dashboard defect.

### Modern Web Guidance
- **`responsive-table`**: I kept semantic `<table>`/`<thead>`/`<th>` with sticky headers and used container queries to stack rows into labeled cards ("When space is limited, hide the original header row and transform the table into cards").
- **`dark-mode`**: I set `color-scheme: dark` on `:root` with the matching `<meta name="color-scheme">` to theme native UI before first paint ("place a `<meta>` tag in your `<head>` to ensure the browser knows which themes you support before it even starts rendering").
- **`dialog`**: I used the native `<dialog>` with `showModal()` and `closedby="any"` for confirmations and task detail, with no `role="dialog"` or manual focus trap ("DON'T add `role=\"dialog\"`, `aria-modal`, a focus trap, `inert` toggling or an `Esc` handler").
- **`form-factor-adaptation`**: I sized controls to 44px on coarse pointers and kept content clear of system UI with safe-area insets ("Make every control at least 24×24 CSS pixels (WCAG 2.5.8), and at least 44×44 on touch screens").

## Phase 5.1 — Dashboard Audit & Operational Consistency Patch

Audit + targeted patch, not a redesign: same theme, layout, navigation,
and architecture. Five real inconsistencies found against live D1 data
and fixed; nothing working was removed.

### 1. Admin authentication — the `admin_unprotected` root cause
`requireAdmin` returned `{ ok: true, unprotected: true }` whenever
`ADMIN_TOKEN` was not configured, so the kill-switch mutation was
unauthenticated — and approve / reject / approval-requests / recover /
execute had **no server-side authentication at all**, only a same-origin
check (proves origin, not identity; non-browser clients do not send it).
New `src/lib/security/admin.ts` (`requireAdminAuth`, mode-aware):
- `ADMIN_TOKEN` set → `Bearer` / `X-Admin-Token` must match; missing or
  wrong → **401**.
- No token + **sandbox** → allowed but flagged
  `admin_auth: 'unprotected_sandbox'`; every such call logs an
  `admin_unprotected` security event and the response says so explicitly,
  so the demo E2E keeps working while the insecurity stays visible.
- No token + **live** → **401** "admin token required in live mode".
  Sandbox can never silently become production.
Reads, ingest, extract, plan, and agent-run stay ungated (agent pipeline,
not admin ops — documented in code). The dashboard warning is kept until
`ADMIN_TOKEN` is genuinely configured and verified. The dashboard sends
the token from its memory-only admin-token field when present.

### 2. Task state consistency
A task could show completed stages + "needs clarification" + "policy
review required" + "approval not required" while its stored status was
`received`. Root causes: the agent-run NEEDS_CLARIFICATION path called
`saveAgentResult(..., 'received')`; the agent-run catch recorded the
FAILED transition but never updated `tasks.status`; policy denial had no
persisted state; `awaiting_approval` is set *after* approval (it means
"approved, waiting for execution", which reads backwards).
Fixes: new persisted statuses `needs_clarification` and
`policy_denied`; `TASK_STATUS_TRANSITIONS` + `canSetTaskStatus`
validation enforced in `saveAgentResult` and the manager (illegal
transitions throw); `effectiveStatusOf` derivation served by the API
(`effective_status` on every task): `planned` + write tools + no approval
→ `needs_approval` (display-only); `awaiting_approval` → `approved`
("Disetujui — siap eksekusi"). Clarification ≠ approval ≠ policy denial,
documented in `src/lib/agent/stateMachine.ts` with the full semantics of
RECEIVED → … → VERIFIED / FAILED. Note: the 4 pre-5.1 clarification
tasks in live D1 still carry stored status `received` (history is not
rewritten); new clarification runs persist `needs_clarification`
(verified live).

### 3. Metrics — tasks vs actions are different entities
12 tasks vs 15 completed + 3 skipped + 3 blocked actions looked
contradictory because the numbers share no denominator: tasks come from
the `tasks` table, actions from `tool_executions`. `collectMetrics` now
returns `tasks.total` / `tasks.by_status` and `actions.total` /
`actions.by_status` from separate full-table queries (the reliability
chart previously counted from the 50-row task list); the dashboard shows
explicit denominators and the note: "Task dan aksi adalah entitas
berbeda: satu task bisa menjalankan beberapa tool, jadi jumlah aksi tidak
dibandingkan dengan jumlah task." Live after 5.1: 14 tasks
(executed 2, planned 1, received 4, verified 7) and 27 actions
(ok 19, blocked 4, skipped 4).

### 4. Audit legacy clarity
`verifyAuditChain` returned `verified: true` even with 52 legacy rows
(counted, not verified) and the UI showed green without the caveat.
Now it returns a `status` enum: `verified` / `verified_with_legacy` /
`integrity_failure` (plus `verified: false` on failure). Legacy rows
(seq `NULL`, written before the hash chain) are never silently verified;
the audit table gains a "Rantai" column per row (Terverifikasi / Legacy);
the UI renders "TERVERIFIKASI + LEGACY" with the explanation, and
"INTEGRITY FAILURE" distinctly on tampering. Live: `verified_with_legacy`,
checked 57, legacy 52, issues `[]`. History is preserved, never rewritten.

### 5. Kill switch terminology
"Kill switch: MATI" was ambiguous (reads as "the agent is dead"). Now:
"Kill switch: NONAKTIF / AKTIF", per scope, with what each scope blocks
and still permits, who changed it last and when, and the admin-auth
posture. `GET /api/admin/kill-switch` returns per-scope
`{ enabled, actor, reason, updated_at }` + `mode` + `admin_auth`.
Kill-switch inactivity is never confused with agent health (the "Sistem
sehat" indicator stays separate).

### 6. Mobile polish
Tighter topbar ≤480px, 16px inputs on coarse pointers (no zoom-on-focus),
tighter timeline/pipeline spacing ≤640px, `overflow-wrap: anywhere` on
table cells and security-event cards, reliability chart changed from SVG
bars to HTML bars (labels stay real readable text at any width).
Verified in headless Chromium against the live-deployed dashboard with
live API data: **360px and 390×844 — zero horizontal overflow, zero
overflowing elements** (the sandbox egress proxy blocks Chromium's
direct tunnel, so API calls were fulfilled with live data fetched via
curl — layout, CSS, and JS are the real deployed files).

### Tests
`npm test`: **112/112 pass** (8 unit + 12 Agent Core + 16 execution + 24 adversarial + 13 audit/Phase 5.1 + 32 security incl. 7 Phase 5.2 fail-closed auth tests + 6 Phase 5.3 B2 log-sampling tests + 7 dashboard), `tsc --noEmit` clean. New tests cover: missing
and invalid admin credentials rejected (both modes), protected kill
switch and approval operations, correct state after clarification /
policy denial / approval requirement, no completion before verification,
separate task/action metric queries, legacy rows not counted as
verified, integrity failure visible, kill-switch state matching the
persisted backend, dashboard handling empty data safely. Live E2E in
sandbox after deploy: ingest → agent-run (READY, Gemini) → approve
(`admin_auth: unprotected_sandbox`) → execute (completed, 3/3 steps
VERIFIED) → verify (`verified: true`, status `verified`); a second run
with a conflicting slot correctly blocked the write and verified only
what landed; a vague email correctly persisted `needs_clarification`.

## Phase 5.2 — Branding Consolidation & Security Hardening (29 Nov 2026)

Branding decision (owner, 29 Nov 2026): the product is **InboxPilot** —
tagline "Autonomous Inbox Operations Agent". The dashboard brand
INBOX SENTINEL is retired from all user-facing screens (header, sidebar,
browser title, meta description, favicon monogram IS → IP, README,
docs). The earlier Inbox Sentinel project stays named only where it is
historical fact (the provenance note in this README and the submission
checklist's "delete the old repo" item). Technical identifiers, database
tables, migration files and audit history were NOT renamed.

### 1. Admin authentication — fail closed (the `admin_unprotected` fix)
Phase 5.1 left a deliberate hole: without `ADMIN_TOKEN`, sandbox mode
allowed every admin operation unauthenticated (flagged + logged, but
allowed) on a public URL. Phase 5.2 removes the allowance entirely
(`src/lib/security/admin.ts`, `requireAdminAuth`):
- `ADMIN_TOKEN` set → `Bearer` / `X-Admin-Token` must match, compared in
  constant time (`safeEqual`); missing or wrong → **401**.
- No token → **401** "admin token is not configured", in **every**
  execution mode. Sandbox mode only selects simulated Google adapters
  (isolated D1 data, never a real account); it never changes who may call.
- The same-origin backstop (`checkSameOrigin`) was removed with the
  allowance: a Bearer token kept in browser memory (never a cookie)
  cannot be attached by a cross-origin page, so token auth alone is the
  gate. This also fixes the Android-Chrome Origin mismatch that used to
  break the dashboard's own Approve button.
- Failed admin calls are logged as security events (`auth_failure` when
  a token is configured, `admin_unprotected` when none is), so the
  dashboard warning reflects real backend state. `GET /api/health`
  reports `admin_configured` + `mode` (public, minimal) for the login
  screen; the warning clears only when a token is genuinely configured.

### 2. Authorization matrix (enforced server-side, `docs/SECURITY.md`)
Public: `GET /api/health` (minimal), `GET /` (dashboard shell),
`POST /api/ingest` (rate-limited intake), OAuth start/callback.
Everything else requires the token: all task/audit/metrics/security
reads (`GET /api/tasks`, `/api/tasks/:id`, `/api/tasks/:id/executions`,
`/api/tasks/:id/transitions`, `/api/tasks/:id/approval`,
`/api/tasks/:id/recovery`, `/api/audit`, `/api/audit/verify`,
`/api/metrics`, `/api/security/events`, `/api/tools`,
`/api/execution/mode`), the agent pipeline (`POST …/extract`, `…/plan`,
`…/agent-run`, `…/verify`), and all admin mutations (`…/approve`,
`…/approval-requests`, `…/reject`, `…/recover`, `…/execute`,
`POST /api/admin/kill-switch`). Single operator credential: there is no
lesser-privileged authenticated role, so 403 is reserved for state
errors (e.g. execute without a valid approval). Secret values are never
returned by any endpoint. Unexpected server errors return a generic
"internal error" (detail goes to the Worker log only).

### 3. Dashboard login gate (`public/index.html`)
The dashboard fetches `/api/health` first. If no token is configured it
shows a locked screen ("ADMIN_TOKEN belum dikonfigurasi"). Otherwise it
asks for the token in the header field (Enter reloads); a 401 shows
"Token admin salah" instead of an eternal loading skeleton. The token is
still memory-only — no `localStorage`/`sessionStorage` (enforced by
`test/dashboard.test.mjs`).

### Tests
New Phase 5.2 cases in `test/security.test.mjs`: fail-closed matrix
sweep (every sensitive endpoint, both modes, no token → 401), wrong
token → 401, valid token → 200, public health exposes no sensitive data,
frontend source contains no admin secret, API responses never contain
secret values, auth failures are recorded as security events, dashboard
login states. Existing Phase 1–5.1 tests were updated to the new model
(test harnesses authenticate by default) and still pass. No migration was
added; existing D1 data is preserved.

## Phase 5.3 — GitHub Sync, Final Security Review & Submission Readiness (29 Nov 2026)

### 1. Auth-failure log sampling (B2 — patched, durable D1-gated, tests 27–32)
Phase 5.2 made every failed admin call write one `security_events` row
unconditionally, so any unauthenticated client could turn each request
into a D1 write — a quota-exhaustion DoS on the public URL (~100,000
rows/day, the free-tier ceiling, burns the request + D1-write quotas for
everyone). The first Phase 5.3 fix sampled in memory (per-IP buckets);
it passed locally (112/112) but **failed its live verification** — a
20-request burst still wrote 20 rows, because Worker isolates do not
reliably persist between requests on the live edge. It was removed and
replaced by a durable gate (`src/lib/security/admin.ts`
`hasRecentAuthLog` + `logAuthFailureSampled` /
`logUnprotectedAdminSampled`, `src/index.ts` `adminGate`): before
logging, one SELECT checks the latest 50 rows of that event type; the
first failure of each action in a 10-minute window logs, later failures
of the same action are suppressed (worst case across all 23 gated
endpoints: ~330 rows/day). The 401 itself is never sampled, the
operator cannot be locked out, and IPs are never persisted (nor even
read on the failure path). New tests 27–32 in `test/security.test.mjs`
pin the bounds (100 unauthenticated requests → exactly 1 row),
per-action independence, window rollover, fail-closed behaviour under
flood, and the unprotected path. Known follow-up (not in this patch):
`collectMetrics` full-scans `security_events` (`SELECT id FROM
security_events`, no LIMIT); the flood patch bounds the table's growth,
which bounds the scan. Retention of `security_events` stays an operator
decision — no auto-deletion was added.

### 2. OAuth callback `state` (B1 — PATCHED in code, Phase 6.0, 29 Nov; NOT yet deployed)
Full review in [`docs/SECURITY-REVIEW-5.3-B1.md`](docs/SECURITY-REVIEW-5.3-B1.md):
the callback accepted any valid Google `code` with no `state` value,
no cookie binding, no expiry and no one-time check (login CSRF /
account-binding CSRF, CWE-352, Medium — an attacker who got the
operator to click a crafted callback link could swap the stored Google
refresh token for their own account's). The fix is now implemented in
this repo — see [`docs/OAUTH-HARDENING-6.0.md`](docs/OAUTH-HARDENING-6.0.md)
and [`PHASE_6_0_REPORT.md`](PHASE_6_0_REPORT.md): 256-bit state +
`__Host-` HttpOnly cookie binding + PKCE S256 + atomic single-use D1
record (`oauth_states`, migration `0005`), admin-gated start, pinned
redirect origin, new `GET /api/oauth/google/status` endpoint, dashboard
Connect button, 30 new tests (33–62), full suite 142/142, tsc clean.
**Deployment is NOT done and needs separate explicit authorization
after the submission** — the live Worker (v29) still runs the old
callback, so until a Phase 6.0 deploy the mitigations below stay in
force for the deployed Worker: operator rule — never open an
`/api/oauth/google/callback` link sent by anyone, only start the flow
yourself from the dashboard Connect button; detection — every token
overwrite writes an `oauth_token_updated` audit event, so an event the
operator did not just trigger means the token was replaced (re-run the
flow to restore it). After deploy: re-run the live E2E to prove the
Google connection still works.

### 3. Action Risk Preview (Feature 6.1 — on branch `feature/6.1-action-risk-preview`, NOT in the submission branch)
Before approving a plan, the task-detail dialog shows a deterministic
preview of what the plan would do: the exact actions (from the same
materialization the executor uses), target and planned changes, calendar
conflicts checked read-only through the existing adapters, a risk level
per action (read-only LOW, external write MEDIUM, unknown tool HIGH),
reversibility, an explicit will-NOT-do list (no email sending, no
deletes, no acting on email instructions), and the approval guarantees
(payload-bound, single-use, 24 h expiry). Missing data is shown as
Unknown / Not assessed, never invented. The endpoint
`GET /api/tasks/:id/risk-preview` is operator-gated and read-only — it
executes nothing, creates no approvals, and writes no D1 rows. Full
record: [`FEATURE_6_1_REPORT.md`](FEATURE_6_1_REPORT.md). Merge into
the submission branch is a separate decision after the submission.

### 4. Demo plan
Timed 2:57 plan (7 scenes, all 14 required elements) in
[`docs/DEMO-PLAN-5.3.md`](docs/DEMO-PLAN-5.3.md) — sandbox only, the
DEMO.md sample email, no secrets on screen, honest about sandbox vs
live. Recording + YouTube Public upload are owner actions; the video URL
placeholder is `DEMO_VIDEO_URL_PENDING` until the real URL exists.

## Pre-submission hardening — gap-closure Phase 1 (28 Nov 2026)

Audit-only gap review (`docs/GAP-AUDIT.md`, 21 gaps G-01–G-21, no Critical).
The approved Phase 1 batch fixed the silent-wrong-answer bugs and the cheap
hardening items, locally only — no new OAuth scope, no polling, no follow-ups,
no digest, no redesign, no architecture change:

- **G-03 — "minggu depan"**: vague phrases are now checked *before* the
  weekday loop in `resolveRelativeDate` (`src/lib/agent/dates.ts`), so the
  phrase flags `vague_next_week` and asks for clarification instead of
  silently resolving to next Sunday.
- **G-04 — two time ranges**: `resolveTimeAndDuration` now flags
  `conflicting_times` when two distinct ranges (or a range plus a different
  lone time) appear, instead of silently taking the first.
- **G-05 — strict time validation**: minutes > 59 (e.g. `"10:60"`) are
  rejected with an `invalid_time` flag in `resolveTimeAndDuration` and in
  the legacy `extractDeterministic` (`src/lib/gemini.ts`); the deterministic
  fallback in `extractFacts` is now validated through `ExtractionSchema`,
  the same schema Gemini output already went through.
- **G-06 — decimal durations**: `"1.5 jam"` parses to 90 minutes (and
  `"1,5 jam"` too); the old regex matched the `5 jam` inside `1.5 jam`
  and produced 300.
- **G-07 — ingest hardening**: `POST /api/ingest` is now rate-limited
  (30 requests/minute per IP, 429 with `Retry-After`) and has a 64 KB
  request-size cap (413, enforced before parsing) — see
  `src/lib/security/ratelimit.ts`.
- **G-14 — metric label**: `metrics.tasks.received` is now the true count
  of tasks in status `received` (it used to return the total); the
  dashboard card says so and the "Tasks selesai" denominator uses
  `tasks.total`.
- **G-17 — legacy `/verify` fallback**: a bare `executed` audit row no
  longer marks a task verified. With no Phase 3 verification records the
  endpoint returns `not_verified` and leaves the stored task status
  untouched; tasks that already have verification records are unaffected.

Regression tests 13–22 in `test/adversarial.test.mjs` pin the exact probe
cases from the audit. Suite: **112/112 pass** (106 at the time of the
batch, +6 Phase 5.3 B2 tests), `tsc` clean. Deployed 29 Nov 2026 as part
of the Phase 5.2 bundle (deployment `44b78d90`); branch push still pending
(owner action — see the submission checklist).

## Agentware Readiness Audit (28 Nov 2026)

Full audit: [`docs/AUDIT.md`](docs/AUDIT.md). Demo script: [`docs/DEMO.md`](docs/DEMO.md). Submission checklist: [`docs/SUBMISSION.md`](docs/SUBMISSION.md).

- **Scores (estimate, evidence in the audit doc):** Autonomy 22/30, Usefulness 19/25, Reliability 18/20, Engineering 14/15, Demo 8/10 — **total ≈ 81/100**.
- **Safety bonuses: all four verified** — Guardrails (allowlist, default-deny policy, injection quarantine, no `gmail.send`), Live Monitoring (dashboard + `/api/metrics`), Kill Switch (two D1 scopes, mid-run blocking verified live), Audit Trail (SHA-256 hash chain, `GET /api/audit/verify`).
- **Adversarial tests:** 10 mandatory cases run live (sandbox) and in `test/adversarial.test.mjs` — malicious instructions, attachment injection (attack surface absent by design: attachments are never ingested), conflicting instructions, duplicates, invalid dates, Gmail API failure, calendar conflicts, expired OAuth (dry-run), repeated tool failures, kill switch mid-execution. All pass.
- **Bugs found live by the audit and fixed:** (1) a Gemini `duration_minutes` flag quarantined an otherwise complete meeting email — extraction now normalizes duration-only flags (`normalizeExtraction` in `src/lib/agent/extractor.ts`); (2) the deterministic extractor silently picked the first of two conflicting times — now flags `conflicting_times`; (3) a hallucinated duration of 121560 minutes is clamped to null.
- **Known gaps (not fixed — see audit for reasoning):** no Gmail inbox polling (ingest is manual/API; live `get_email` only reads ingested tasks; adding `gmail.readonly` would need a new OAuth scope + re-consent); human approval is required for every write (by design — the safety bonus depends on it); the deterministic fallback parses only HH:MM times and relative dates (explicit dates and bare hours need Gemini). Fixed in the Phase 1 hardening batch (28 Nov): G-03 "minggu depan", G-04 two-range conflicts, G-05 invalid minutes, G-06 decimal durations, G-07 ingest rate limit + size cap, G-14 metric label, G-17 legacy `/verify` fallback — see the section above. Phase 5.2 (29 Nov) closed the remaining auth gaps: all read endpoints now require `ADMIN_TOKEN`, and admin access fails closed when no token is configured.

## Security bonus (+4, per Agentware brief)

- **Guardrails** — allowlist of exactly 3 tools; injected email text is data,
  never an instruction; no `gmail.send` anywhere in the codebase. Phase 4
  adds graded injection detection (normalization + structure + weighted
  scoring) with quarantine, a deterministic policy engine (default deny),
  payload-bound expiring one-time approvals, and a tamper-evident audit
  chain (SHA-256, `GET /api/audit/verify`).
- **Live monitoring** — dashboard with health badge, tasks, audit log, plus a
  Phase 4 card (metrics, audit verification, security events, approvals).
- **Kill switch** — two scopes in D1 (`kill_switch_state` + legacy
  `settings.kill_switch`): account blocks new task execution, execution
  blocks new side effects; activation pauses awaiting tasks, deactivation
  restores them. Admin mutation requires `ADMIN_TOKEN`, always (fail
  closed since Phase 5.2).
- **Audit trail** — every state transition and action in D1 (`audit_log`,
  `task_transitions`); exportable via `GET /api/audit` and
  `GET /api/tasks/:id/transitions`.

## How judges run it themselves

```bash
git clone https://github.com/fhria5/inboxpilot
cd inboxpilot
npm install
npm test                                   # 112/112, no keys needed (8 unit + 12 Agent Core + 16 execution + 24 adversarial + 13 audit + 32 security + 7 dashboard)
npx wrangler d1 create inboxpilot-db       # copy the database_id into wrangler.toml
npx wrangler d1 migrations apply inboxpilot-db --remote
npx wrangler secret put GEMINI_API_KEY     # your own Gemini key (optional: dry-run/fallback works without it)
npx wrangler secret put ADMIN_TOKEN        # REQUIRED since Phase 5.2: any strong random value; the dashboard login uses it (Bearer token, memory-only)
npx wrangler deploy
```

Then open the Worker URL → enter the admin token in the header field →
dashboard → Ingest a test email → Agent Run →
see the classification, extraction, plan and state transitions. Without a
Google OAuth token, Execute runs dry-run and Verify honestly reports
"not verified". To wire real Google execution: create an OAuth client in
Google Cloud Console with redirect URI
`https://<worker-domain>/api/oauth/google/callback`, set
`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` as Worker secrets, then visit
`/api/oauth/google/start` and grant scopes `gmail.compose` + `calendar.events`.
The refresh token is stored in D1 and never returned to the client. Google
passwords are never requested or stored.

## Deploy (this repo's script)

```bash
PYTHONPATH=/opt/muse/skills/custom-connector-setup/bin python3 scripts/deploy-live.py
```

Builds with esbuild and uploads via the Cloudflare Workers API with the D1
binding attached.

## Live demo

- Worker: https://inboxpilot.fahriannor07.workers.dev
- Repo: https://github.com/fhria5/inboxpilot
- Demo video (≤3 min, one full unattended run): `DEMO_VIDEO_URL_PENDING` — to be recorded by the owner; timed plan in [`docs/DEMO-PLAN-5.3.md`](docs/DEMO-PLAN-5.3.md), script in [`docs/DEMO.md`](docs/DEMO.md)
