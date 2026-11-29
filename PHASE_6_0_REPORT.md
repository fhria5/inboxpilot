# InboxPilot — Phase 6.0 Report: OAuth Security Hardening

Date: 29 Nov 2026 ~13:10 WITA. Operator authorization: "Gas" (29 Nov
2026 ~12:58 WITA) for implementation. Production deployment NOT
authorized — that needs a separate explicit authorization after the
Agentware submission.

## Verdict

**IMPLEMENTATION COMPLETE — PREVIEW READY.**

The B1 OAuth hardening from the ChatGPT blueprint
(`docs/OAUTH-HARDENING-BLUEPRINT-6.0.md`) is implemented in the repo,
tested (30 new tests, full suite 142/142), type-checked clean, and
committed + pushed to GitHub. No production migration ran, no Worker
was deployed, no secret changed, no live re-consent happened. The live
Worker (v29) still runs the old callback — B1 is open in production
until a Phase 6.0 deploy.

## What was built

- `src/lib/security/oauth.ts` (new, 8 KB) — state/PKCE/cookie/origin
  helpers, atomic consume, connection status, bounded cleanup.
- `migrations/0005_oauth_state_security.sql` (new) — `oauth_states`
  table + expiry index, additive only.
- `src/index.ts` — hardened start (admin-gated, rate-limited, pinned
  origin, state + PKCE, cleanup) and callback (validate-before-exchange,
  fail closed, cookies cleared on every outcome), new status endpoint.
- `src/lib/security/ratelimit.ts` — `oauthRateLimiter` (10/min/IP).
- `src/types.ts` — `Env.OAUTH_ALLOWED_ORIGINS`.
- `public/index.html` + `src/dashboard.ts` (regenerated) — "Koneksi
  Google" card (status + Connect button via fetch-then-navigate +
  `?oauth=` outcome messages).
- `test/security.test.mjs` — FakeD1 extended + 30 new tests (33–62).
- Docs: `docs/OAUTH-HARDENING-6.0.md` (implementation record),
  `docs/OAUTH-HARDENING-BLUEPRINT-6.0-REVIEW.md` (pre-implementation
  review), README + `docs/SECURITY.md` + `docs/AUDIT.md` updated
  (B1 now "patched in code, not deployed").

## Acceptance criteria (blueprint §18.J)

| Criterion | Status |
|---|---|
| Existing tests still pass | PASS — 112/112 existing, 142/142 total |
| New OAuth tests pass | PASS — 30 new tests (33–62) |
| `npx tsc --noEmit` clean | PASS |
| No secrets in audit logs | PASS — test 59 asserts state/code/verifier/token absent from `/api/audit` |
| No direct production migration/deploy | PASS — none performed (see below) |
| No scope changes | PASS — `gmail.compose` + `calendar.events`, unchanged |
| No polling / no new features | PASS — no new product behaviour |
| Code review: no state confusion, correct consumption, redirect pinned | PASS — reviewed against the real code before + after implementation |
| Sandbox default unchanged | PASS — `EXECUTION_MODE=sandbox` in wrangler.toml untouched |
| Dashboard state changes without redesign | PASS — one card added to the existing Security view |

## Deviations from the blueprint (all deliberate, recorded)

1. **§8.C "preserve the status endpoint"** — no such endpoint existed.
   Added `GET /api/oauth/google/status` instead (small, new, admin-gated).
2. **Refresh-token preservation** — already worked in the old code
   (upsert only when present). Kept + pinned with tests 51–52, not
   "fixed".
3. **Admin-gating `GET /start`** — implemented via dashboard
   fetch-then-navigate. A plain browser navigation to `/start` now
   401s; the dashboard Connect button is the supported path. (The 5.4
   design had chosen not to gate start; the blueprint's gating won
   because the dashboard can carry the token.)
4. **Two hashes → one secret.** Cookie holds the raw state; D1 stores
   only its SHA-256 hash. No `browser_binding_hash` column — the
   blueprint's second hash would have hashed the same value.
5. **PKCE implemented** via a second HttpOnly cookie (no new secret),
   not encrypted D1 storage. Callback fails closed without it.
6. **Constants:** purpose `google_connect`, INTEGER unix timestamps,
   256-bit state (blueprint choices over the 5.4 design's UUID/TEXT).
7. **Rate limiting** uses the existing in-memory fixed-window limiter
   (same per-isolate caveat as ingest), 10/min/IP on start AND callback.
8. **Config error is pre-validation:** it does not consume the state
   and does not clear the cookies, so the same callback retries cleanly
   after config is fixed (test 48).
9. **Cookie scope:** `__Host-` prefix + `Path=/` (blueprint) instead
   of the 5.4 design's `Path=/api/oauth/google`.
10. **Audit events:** `oauth_connected` is superseded by
    `oauth_token_updated` + `oauth_connection_verified` (nothing read
    the old name).

## Bugs found and fixed during implementation

- `Response.redirect()` responses have immutable headers — appending
  `Set-Cookie` threw "immutable" (500 on start). Fixed by building
  redirect responses with `new Response(null, {status: 302, headers:
  {Location}})` and appending cookies to the mutable response. This
  was caught by the new tests before any deploy.
- FakeD1 (test harness) could not express the atomic consume: extended
  with comparison operators, `IS [NOT] NULL`, multi-clause
  UPDATE/DELETE, and literal NULL in INSERT. All pre-existing tests
  still pass unchanged.

## Preview deployment steps (local / wrangler dev)

1. `npx wrangler dev` (or `npm run dev`) — serves the worker locally
   with the local D1 from `wrangler.toml`.
2. Apply migration 0005 locally: `npx wrangler d1 migrations apply
   inboxpilot-db --local` (verify `oauth_states` exists).
3. Set `.dev.vars`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `ADMIN_TOKEN` (never commit).
4. Open `http://localhost:8787`, enter the admin token, Security view →
   "Koneksi Google" → Hubungkan → complete Google consent → expect
   `/?oauth=ok` and status Terhubung.
5. Negative preview: repeat with a tampered `state` param (edit the
   callback URL) → expect `/?oauth=error&reason=state_mismatch` and no
   token stored.
6. `npm test` (142/142) + `npx tsc --noEmit` (clean) before any deploy.

## What remains (operator, after the submission)

1. **Authorize the production deploy** (separate explicit approval).
2. Apply migration `0005` to the production D1 (additive; dry-run
   against a local D1 copy first).
3. Deploy the Worker via the usual KV-chunk route (same as v29).
4. Live checks: status endpoint → `not_connected` (token untouched);
   dashboard Connect → full Google flow → `/?oauth=ok` → status
   `connected`; re-run the live E2E (Calendar event + Gmail draft,
   read-back verified).
5. Rollback (if needed): redeploy v29. The `oauth_states` table is
   inert without the new code; the stored refresh token is never
   touched by the patch or the rollback. NEVER roll back by disabling
   validation in the new code.

## Remaining uncertainty

- The atomic consume was verified against FakeD1 (extended to match
  D1 semantics) and by the concurrent-callback test, NOT against real
  D1 transaction behaviour. The first production deploy must include
  the concurrent-callback live check (two callbacks, same state →
  exactly one succeeds).
- The in-memory OAuth rate limiter is per-isolate, like ingest — a
  determined flood across many isolates is not bounded by it. The
  callback's D1 writes are bounded by the limiter + the state row
  requirement, but a sustained multi-isolate flood was not tested live.
- `__Host-` cookies require HTTPS; the dashboard is served over HTTPS
  in production and `http://localhost` in dev (Secure cookies are
  accepted on localhost by browsers). If a preview deployment runs
  over plain HTTP on a non-localhost host, the cookies will be
  rejected and the flow will fail with `missing_state` — use HTTPS
  previews only.
