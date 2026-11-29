# InboxPilot — OAuth Security Hardening 6.0 (implemented, NOT deployed)

Status: **IMPLEMENTATION COMPLETE — PREVIEW READY. Production deployment
NOT done.** Implements the Phase 5.3 B1 finding
(`docs/SECURITY-REVIEW-5.3-B1.md`: OAuth callback accepts any valid Google
`code` with no `state` validation — login CSRF / account-binding CSRF,
CWE-352, Medium) from the ChatGPT blueprint
(`docs/OAUTH-HARDENING-BLUEPRINT-6.0.md`), as reviewed in
`docs/OAUTH-HARDENING-BLUEPRINT-6.0-REVIEW.md`.

**Deployment boundary:** this phase changes local code + tests + docs
only. No production migration ran, no Worker was deployed, no secret
changed, no live re-consent happened. The deployed Worker (v29) still
runs the old callback — B1 is open there until a Phase 6.0 deploy, which
needs separate explicit operator authorization after the Agentware
submission. Full report: `PHASE_6_0_REPORT.md`.

## What changed

### New files
- `migrations/0005_oauth_state_security.sql` — additive migration:
  `oauth_states` (`state_hash` TEXT PK, `purpose` TEXT CHECK
  `='google_connect'`, `expires_at` INTEGER unix, `created_at` INTEGER
  unix, `consumed_at` INTEGER unix NULL) + index on `expires_at`.
  No existing table touched; the stored refresh token is never modified
  by the migration.
- `src/lib/security/oauth.ts` — helpers: `randomBase64Url` (CSPRNG),
  `sha256Hex` / `pkceChallenge` (S256), `parseCookies`, `oauthCookie` /
  `clearOAuthCookie` (`__Host-` attributes), `allowedOAuthOrigin`,
  `createOAuthState`, `consumeOAuthState`, `getGoogleConnectionStatus`,
  `cleanupExpiredOAuthStates`, `statesMatch` (constant-time via
  `safeEqual`).
- `docs/OAUTH-HARDENING-6.0.md` (this file).

### Changed files
- `src/index.ts` — hardened `GET /api/oauth/google/start` (admin-gated,
  rate-limited 10/min/IP, pinned origin, state + PKCE, bounded cleanup,
  `oauth_state_created` audit), hardened `GET
  /api/oauth/google/callback` (validate-before-exchange, fail closed,
  cookies cleared on every outcome), new `GET
  /api/oauth/google/status` (admin-gated, existence only).
- `src/lib/security/ratelimit.ts` — `oauthRateLimiter` (10/min/IP).
- `src/types.ts` — `Env.OAUTH_ALLOWED_ORIGINS` (optional, comma-separated).
- `public/index.html` + `src/dashboard.ts` (regenerated) — "Koneksi
  Google" card in the Security view (status + Connect button using
  fetch-then-navigate + `?oauth=` outcome messages).
- `test/security.test.mjs` — FakeD1 extended (comparison operators,
  `IS [NOT] NULL`, multi-clause UPDATE/DELETE, literal NULL in INSERT,
  `oauth_states` table) + 30 new OAuth tests (33–62).
- `README.md`, `docs/SECURITY.md`, `docs/AUDIT.md` — B1 now "patched in
  code, not deployed".

## How the hardened flow works

1. **Start** (`GET /api/oauth/google/start`, admin token required):
   rate-limit check → client configured? → origin in allowlist?
   (production + `http://localhost`, plus `OAUTH_ALLOWED_ORIGINS`) →
   bounded cleanup of state rows expired > 1 h ago (max 50, best-effort)
   → create state (256-bit random, SHA-256 stored, 10-min expiry) +
   PKCE verifier (32 random bytes) → redirect to Google with `state` +
   S256 `code_challenge` → set two `__Host-` cookies (HttpOnly, Secure,
   SameSite=Lax, Path=/, Max-Age=600) → audit `oauth_state_created`.
2. **Callback** (`GET /api/oauth/google/callback`, public redirect):
   origin allowlist → rate limit → Google denial? → code present? →
   client configured? (if not: redirect `reason=config`, state and
   cookies PRESERVED so the same callback retries after config is fixed)
   → state param present? → state cookie present? → param == cookie
   (constant-time)? → consume state (SELECT for the reason, then
   conditional `UPDATE … WHERE state_hash = ? AND consumed_at IS NULL
   AND expires_at > ?`, proceed only if exactly 1 row changes) →
   PKCE verifier cookie present? → exchange code (+ `code_verifier`)
   → validate returned scopes (if present, all requested scopes must
   be granted) → store refresh token ONLY if Google returned one
   (preservation) → audit + redirect `/?oauth=ok`. Every failure
   redirects to `/?oauth=error&reason=<fixed-code>` (or `/?oauth=denied`)
   with both cookies cleared. The `code`, raw `state`, verifier and
   tokens are never logged.
3. **Status** (`GET /api/oauth/google/status`, admin token required):
   `{connected, provider: 'google', scopes, status}` — existence only,
   never the token.

## Decisions made during implementation (resolving the review)

1. **No status endpoint existed** (blueprint §8.C said "preserve") —
   ADDED `GET /api/oauth/google/status` (small, new, admin-gated).
2. **Refresh-token preservation already worked** — kept the behaviour
   (upsert only when present) and pinned it with tests 51–52.
3. **Gating `GET /start` with admin auth** — implemented via dashboard
   fetch-then-navigate (`redirect: 'manual'`, read `Location`, navigate).
   A plain browser navigation to `/start` now 401s; the dashboard
   Connect button is the supported path. (The 5.4 design had chosen not
   to gate start; the blueprint's gating won because the dashboard can
   carry the token — documented here so the choice is explicit.)
4. **Two hashes → one secret.** The cookie holds the raw state; D1
   stores only its SHA-256 hash. The cookie IS the binding (param +
   cookie must match the same stored hash). No `browser_binding_hash`
   column. (The blueprint's second hash would have hashed the same
   value.)
5. **PKCE implemented** via a second HttpOnly cookie
   (`__Host-ip_oauth_verifier`), not encrypted D1 storage — no new
   secret needed. The callback fails closed without the verifier cookie.
6. **Constants:** purpose `google_connect`; timestamps INTEGER unix;
   state 32 bytes (256-bit); `Max-Age=600`.
7. **Rate limiting:** the same in-memory fixed-window limiter as
   ingest (10/min/IP on start AND callback). Per-isolate approximation,
   documented in `ratelimit.ts` — same caveat as ingest.
8. **Redirect pinning:** allowlist = production origin + localhost
   (any port) + optional `OAUTH_ALLOWED_ORIGINS` env var. A forged
   Host is rejected (400 on start; JSON 400 on callback — no redirect
   to an untrusted origin).
9. **Config error is pre-validation:** it does not consume the state
   and does not clear the cookies, so the same callback URL retries
   cleanly after config is fixed (test 48).

## Audit events (new)

`oauth_state_created`, `oauth_state_rejected` (missing/mismatched/
unknown state, missing verifier), `oauth_state_expired`,
`oauth_state_replayed`, `oauth_callback_denied` (Google denial or
missing code), `oauth_token_exchange_failed` (HTTP status only),
`oauth_token_updated`, `oauth_connection_verified`. The old
`oauth_connected` event is superseded (nothing read it).

## Verification (local only)

- `npx tsc --noEmit` — clean.
- `npm test` — **142/142 pass, 0 fail** (112 existing + 30 new OAuth
  tests 33–62 in `test/security.test.mjs`). No regression in any other
  suite.
- FakeD1 extensions were verified by the full suite (all pre-existing
  tests still pass unchanged).
- NOT verified: production D1 migration, production Worker behaviour,
  live Google re-consent, live E2E against the hardened code. Those
  belong to the deployment step (separate authorization).

## Deployment plan (when authorized, after the submission)

1. Operator reviews `PHASE_6_0_REPORT.md` and authorizes the deploy.
2. Apply migration `0005` to the production D1 (additive; dry-run
   against a local D1 copy first).
3. Deploy the Worker via the usual KV-chunk route (same as v29).
4. Live checks: `GET /api/oauth/google/status` (admin token) →
   `not_connected` (token untouched); dashboard Connect button → full
   Google flow → `/?oauth=ok` → status `connected`; re-run the live
   E2E (Calendar event + Gmail draft, read-back verified).
5. Rollback: redeploy the previous Worker version (v29). The
   `oauth_states` table is inert without the new code (old code never
   reads it), so no data rollback is needed. The stored refresh token
   is never touched by the patch or the rollback. NEVER roll back by
   disabling validation in the new code.
