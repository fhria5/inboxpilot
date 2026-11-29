# InboxPilot — Security Model (Phase 5.2–6.0)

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
| OAuth start (`GET /api/oauth/google/start`) | Operator token (Phase 6.0: dashboard fetch-then-navigate; a plain browser navigation cannot carry a Bearer token) |
| OAuth callback (`GET /api/oauth/google/callback`) | Public redirect from Google, state-validated (Phase 6.0: state + cookie + PKCE + atomic single-use, fail closed) |
| OAuth status (`GET /api/oauth/google/status`) | Operator token (reports existence only, never the token) |
| Read tasks (`GET /api/tasks`, `/api/tasks/:id`) | Operator token |
| Read executions / transitions (`GET …/executions`, `…/transitions`) | Operator token |
| Read approval / recovery (`GET …/approval`, `…/recovery`) | Operator token |
| Read risk preview (`GET /api/tasks/:id/risk-preview`) | Operator token (Feature 6.1: read-only, no execution, no approval creation, no D1 writes) |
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
- The OAuth callback `state` gap (B1) is patched in code in Phase 6.0
  — see "What Phase 6.0 changed" below. The deployed Worker (v29)
  still runs the old callback until a Phase 6.0 deploy, so the operator
  mitigations (never open a callback link from anyone; token-overwrite
  detection via the audit event) stay in force for the deployed Worker.

## What Phase 6.0 changed (29 Nov 2026 — code only, NOT deployed)

- **OAuth `state` (B1, patched in code).** `GET /api/oauth/google/start`
  is now admin-gated (dashboard Connect button uses fetch-then-navigate
  with the admin token), rate-limited (10/min/IP), and issues a 256-bit
  CSPRNG state + PKCE S256 challenge, stored as a SHA-256 hash in a new
  D1 table `oauth_states` (migration `0005_oauth_state_security.sql`,
  additive only) with a 10-minute expiry. The callback validates state
  param vs `__Host-` HttpOnly cookie (constant-time), purpose, expiry,
  then atomically consumes the state (conditional UPDATE, changes === 1)
  BEFORE any token exchange; PKCE verifier from its own `__Host-`
  cookie is required; the redirect origin is pinned to an allowlist
  (production + localhost, extendable via `OAUTH_ALLOWED_ORIGINS`);
  both cookies are cleared on every outcome. New `GET
  /api/oauth/google/status` endpoint (admin-gated, existence only).
  Refresh-token preservation is kept (upsert only when Google returns
  one). No new scopes, no polling, no token-logging (audit events carry
  only failure kinds). 30 new tests (33–62 in `test/security.test.mjs`);
  full suite 142/142, tsc clean. Full record:
  `docs/OAUTH-HARDENING-6.0.md`, `PHASE_6_0_REPORT.md`.
  **Deployment is a separate explicit authorization after the
  submission** — production still runs v29 (B1 open there) until then.
  After deploy: re-run the live E2E to prove the Google connection.

## What Phase 5.3 changed (29 Nov 2026)

- **Auth-failure log sampling (B2, patched, durable).** Every failed admin call
  used to write one `security_events` row unconditionally — a
  quota-exhaustion DoS on a public URL. The first Phase 5.3 fix sampled in
  memory; it passed locally but **failed its live verification** (a
  20-request burst wrote 20 rows — Worker isolates do not reliably persist
  between requests). It was removed and replaced by a durable gate: the
  first failure of each action in a 10-minute window logs (one SELECT
  against the D1 table itself), later failures of the same action are
  suppressed (~330 rows/day worst case across all 23 endpoints). The 401
  is never sampled; the operator cannot be locked out; IPs are never
  persisted. Tests 27–32 in `test/security.test.mjs`. Full review:
  `docs/SECURITY-REVIEW-5.3-B2.md`.
- **OAuth `state` (B1, documented, not patched)** — patched in code in
  Phase 6.0, see the section above. Deployment pending.
- **Known follow-up (not in this patch):** `collectMetrics` full-scans
  `security_events` (`SELECT id FROM security_events`, no LIMIT) on every
  `GET /api/metrics`. The B2 patch bounds the table's growth, which
  bounds the scan. Retention of `security_events` stays an operator
  decision — no auto-deletion was added.
