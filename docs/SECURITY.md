# InboxPilot — Security Model (Phase 5.2)

Single operator credential (`ADMIN_TOKEN`, a Cloudflare Worker secret).
There is no lesser-privileged authenticated role, no user database, and
no session cookie. The dashboard token lives in browser memory only
(never `localStorage` / `sessionStorage`).

## Authorization matrix

| Operation | Required permission |
|---|---|
| Public health status (`GET /api/health`) | Public, minimal only: `ok`, `service`, `time`, `mode`, `admin_configured` |
| Dashboard shell (`GET /`, `/index.html`) | Public (HTML only — all data loads are gated) |
| Ingest email (`POST /api/ingest`) | Public intake: rate-limited (30/min/IP), 64 KB body cap, account kill switch checked |
| OAuth start / callback (`GET /api/oauth/google/*`) | Public (OAuth flow; the callback exchanges a one-time Google code server-side) |
| Read tasks (`GET /api/tasks`, `/api/tasks/:id`) | Operator token |
| Read executions / transitions (`GET …/executions`, `…/transitions`) | Operator token |
| Read approval / recovery (`GET …/approval`, `…/recovery`) | Operator token |
| Read audit (`GET /api/audit`, `/api/audit/verify`) | Operator token |
| Read metrics (`GET /api/metrics`) | Operator token |
| Read security events (`GET /api/security/events`) | Operator token |
| Read tools / mode (`GET /api/tools`, `/api/execution/mode`) | Operator token |
| Read kill switch (`GET /api/admin/kill-switch`) | Operator token |
| Agent pipeline (`POST …/extract`, `…/plan`, `…/agent-run`, `…/verify`) | Operator token |
| Approve / reject / approval-requests (`POST …/approve`, `…/reject`, `…/approval-requests`) | Operator token |
| Recover (`POST …/recover`) | Operator token |
| Execute (`POST …/execute`) | Operator token (+ valid, unexpired, payload-bound approval) |
| Kill switch mutation (`POST /api/admin/kill-switch`) | Operator token |
| Read secret values | Never allowed — no endpoint returns a secret |

Enforcement is server-side in `src/index.ts` (`adminGate`) on every route
above; frontend button visibility is never a control. HTTP status codes:
401 unauthenticated (missing/wrong/not-configured token), 403 state
error (e.g. execute without a valid approval), 400 invalid request,
404 not found, 429 rate limited, 500 generic "internal error" (detail in
the Worker log only, never in the response).

## Authentication (`src/lib/security/admin.ts`)

- `ADMIN_TOKEN` configured → `Authorization: Bearer <token>` or
  `X-Admin-Token` must match, compared in constant time (`safeEqual`).
- `ADMIN_TOKEN` not configured → **401 for every sensitive endpoint, in
  every execution mode**. There is no unauthenticated fallback.
  EXECUTION_MODE (sandbox/live) only selects which Google adapters run;
  sandbox data is isolated D1 data, never a real account — it never
  changes who may call. The Phase 5.1 `unprotected_sandbox` allowance
  and the same-origin backstop were removed in Phase 5.2.
- Failed admin calls are logged as security events (`auth_failure` when
  a token is configured, `admin_unprotected` when none is) and the
  dashboard warning is driven by the real backend state
  (`GET /api/health` → `admin_configured`). A warning clears only when
  a token is genuinely configured.

## Secrets

- Production secrets use Cloudflare Worker secrets only
  (`wrangler secret put ADMIN_TOKEN | GEMINI_API_KEY |
  GOOGLE_CLIENT_ID | GOOGLE_CLIENT_SECRET`). Never committed
  (`.gitignore` covers `.dev.vars`, `.wrangler/`, `dist/`).
- Google refresh tokens live in D1 (`settings.google_refresh_token`)
  and are never returned to the client; the OAuth callback stores them
  server-side.
- All audit/log paths redact secrets (`src/lib/security/redact.ts`:
  API keys, client secrets, access/refresh tokens, Bearer values).
- No endpoint returns a secret value. No secret is printed in logs.

## Security events

Warnings come from backend state, never hardcoded values:
`admin_unprotected` (admin attempted with no token configured),
`auth_failure` (wrong/missing credentials), `prompt_injection`,
policy denials, expired approvals, audit integrity failures. Events are
persisted in D1 (`security_events`) and preserved across deploys.

## What Phase 5.2 did NOT change

- No D1 migration, no data reset, no audit-history rewrite.
- No change to the approval model (payload-bound, expiring, one-time),
  the kill switch (two D1 scopes), the policy engine, or the execution
  manager.
- Ingest stays public by design (it is the product's intake channel)
  and stays rate-limited.
- The OAuth callback has no `state` parameter (pre-existing gap, low
  risk: the callback only accepts a one-time code from Google and stores
  the resulting refresh token server-side). Fixing it needs an OAuth
  re-consent flow and is a follow-up, not part of this phase.
