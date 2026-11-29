# InboxPilot — Security Model (Phase 5.2–5.3)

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
- The OAuth callback has no `state` parameter (reviewed in Phase 5.3,
  `docs/SECURITY-REVIEW-5.3-B1.md`: login CSRF / account-binding CSRF,
  CWE-352, Medium — the callback accepts any valid Google `code` with no
  state value, cookie binding, expiry or one-time check, so a crafted
  callback link clicked by the operator could swap the stored Google
  refresh token for the attacker's account). The minimal patch (state +
  HttpOnly cookie double-submit + single-use D1 record, 4 tests) is
  specified but deliberately NOT applied before the freeze: it touches
  the only path that writes `google_refresh_token`, and breaking
  re-consent with no time to re-verify the live E2E flow would be worse
  than the gap. Mitigations in force: operator rule — never open an
  `/api/oauth/google/callback` link sent by anyone, only start the flow
  yourself at `/api/oauth/google/start`; detection — every token
  overwrite writes an `oauth_connected` audit event, so an event the
  operator did not just trigger means the token was replaced (re-run the
  flow to restore it). Post-freeze (Phase 5.4): implement the patch +
  tests, then re-run the live E2E.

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
- **OAuth `state` (B1, documented, not patched)** — see the bullet above.
- **Known follow-up (not in this patch):** `collectMetrics` full-scans
  `security_events` (`SELECT id FROM security_events`, no LIMIT) on every
  `GET /api/metrics`. The B2 patch bounds the table's growth, which
  bounds the scan. Retention of `security_events` stays an operator
  decision — no auto-deletion was added.
