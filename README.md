# InboxPilot — autonomous email agent (Cloudflare-only)

Email agent that reads an inbox, extracts meeting/deadline requests, checks
calendar conflicts, creates calendar events, and prepares **draft** replies —
without ever sending email automatically.

> **Provenance (honest note for judges).** This is a fresh, in-window
> reimplementation of the Inbox Sentinel design, written from scratch during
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
- **Tests**: 36/36 pass (`npm test`) — 8 Phase 1 unit tests + 12 Agent Core
  acceptance cases (normal meeting, deadline, relative dates, ambiguous date,
  missing duration, prompt injection, invalid Gemini JSON, duplicate email,
  Gemini timeout, empty email, oversized email, D1 persistence) + 16 Phase 3
  execution tests (see below).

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

## Security bonus (+4, per Agentware brief)

- **Guardrails** — allowlist of exactly 3 tools; injected email text is data,
  never an instruction; no `gmail.send` anywhere in the codebase.
- **Live monitoring** — dashboard with health badge, tasks, audit log.
- **Kill switch** — D1 `settings.kill_switch` blocks ingest and execute.
- **Audit trail** — every state transition and action in D1 (`audit_log`,
  `task_transitions`); exportable via `GET /api/audit` and
  `GET /api/tasks/:id/transitions`.

## How judges run it themselves

```bash
git clone https://github.com/fhria5/inboxpilot
cd inboxpilot
npm install
npm test                                   # 36/36, no keys needed
npx wrangler d1 create inboxpilot-db       # copy the database_id into wrangler.toml
npx wrangler d1 migrations apply inboxpilot-db --remote
npx wrangler secret put GEMINI_API_KEY     # your own Gemini key (optional: dry-run/fallback works without it)
npx wrangler deploy
```

Then open the Worker URL → dashboard → Ingest a test email → Agent Run →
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
