# Review: OAuth Hardening Blueprint 6.0 (ChatGPT)

Reviewed by Muse, 29 Nov 2026 ~12:57 WITA, against the real codebase
(`src/index.ts` OAuth routes, `src/lib/exec/adapters.ts`,
`docs/OAUTH-HARDENING-DESIGN-5.4.md`, `docs/SECURITY-REVIEW-5.3-B1.md`).

**Verdict: SOLID — usable as the Phase 6.0 implementation spec, with
5 corrections below. DO NOT implement before the Agentware submission
is complete (demo video + form). The blueprint itself agrees:
"Implementation authorization: Not granted", no migrations during the
freeze.**

## What the blueprint gets right

- B1 root cause and impact stated correctly (callback accepts any valid
  `code`, no state → token replacement → live ops against the
  attacker's account).
- Core protocol matches the 5.4 design: CSPRNG state, SHA-256 hash in
  D1, HttpOnly cookie binding, 10-minute expiry, atomic single-use
  consumption BEFORE the token exchange, fail-closed.
- Migration filename matches the 5.4 design exactly:
  `migrations/0005_oauth_state_security.sql`, additive only.
- Test plan (30 tests) is a genuine improvement over the 5.4 design's
  10 (adds concurrent callbacks, D1 failure, denial handling,
  redaction checks).
- Deployment staging + rollback discipline (never disable validation
  as a rollback shortcut) is correct.
- Scope discipline holds: no new features, no polling, no scope
  expansion, sandbox stays default.

## Corrections — must be resolved before coding

### 1. (Factual error) There is NO existing OAuth status endpoint
Blueprint §8.C says "Preserve the existing status endpoint". No such
endpoint exists: the only OAuth routes are `GET /api/oauth/google/start`
and `GET /api/oauth/google/callback`, and `public/index.html` contains
no Google/OAuth status check at all. The implementation must ADD a
small status endpoint (connected true/false, scopes, no secrets) —
or drop §8.C. Do not code against an endpoint that isn't there.

### 2. (Not a bug) Refresh-token preservation already works
Current callback only upserts when `data.refresh_token` is present
(`src/index.ts`, callback handler). An absent refresh token already
leaves the stored token untouched. Blueprint §7 states the right
requirement, but it is a behavior to preserve + test, not a bug to fix.

### 3. (Design conflict) Gating `GET /start` with admin auth
Blueprint §4.1/§8.A requires admin authentication on the start
endpoint. A plain browser navigation cannot carry a Bearer token, so
this needs a mechanism the blueprint doesn't specify (dashboard
fetch-with-Bearer then navigate to the returned redirect URL; never a
token in a query param — it leaks into logs/history). The 5.4 design
deliberately chose the opposite: no admin-gating of start, because the
state+cookie binding is the actual CSRF defense (an attacker who only
tricks the victim into visiting start gives the victim a fresh state
of their own, not the attacker's). Decide before coding: either
implement fetch-then-navigate, or keep start ungated and document why.
Do not silently pick one.

### 4. (Design muddle) Two hashes, one cookie value
Blueprint §4.2–4.3 stores both `state_hash` and
`browser_binding_hash`, but defines the cookie value as "the raw random
state" — so the binding hash would be the hash of the same value as
the state hash. Either the cookie must carry TWO values (state +
separate binding secret) or the second hash is redundant. The 5.4
design is cleaner: one secret, the cookie IS the binding (param +
cookie must match the same stored hash). Resolve to one explicit
option before coding.

### 5. (Open decisions, small)
- **PKCE is genuinely new** — the current flow sends no
  `code_challenge`/`code_verifier`. Google supports PKCE for web apps,
  but it is optional for confidential clients (a client secret
  exists). Decide yes/no; if yes, decide verifier storage (encrypted
  D1 column vs second HttpOnly cookie). The 5.4 design doesn't mention
  PKCE.
- **Cookie scope:** blueprint uses `__Host-` prefix + `Path=/`; the
  5.4 design used `Path=/api/oauth/google`. The `__Host-` prefix
  mandates `Path=/`, so the blueprint is self-consistent — treat as a
  deliberate change, not an error.
- **Constants differ from the 5.4 design:** state entropy 256 bits
  (blueprint) vs `crypto.randomUUID()` 128 bits (5.4); purpose
  `google_connect` (blueprint) vs `google_oauth` (5.4);
  `expires_at` INTEGER (blueprint) vs TEXT ISO (5.4). All fine —
  pick one of each at implementation so migration and code agree.
- **Rate limiting:** blueprint says "apply the existing Cloudflare
  rate-limiting strategy", but no such strategy exists for the OAuth
  endpoints (only ingest has an in-code limiter). Decide: reuse the
  in-code limiter pattern, or accept ungated start (abuse = D1 row
  spam, bounded by 10-min expiry + cleanup).
- **Dashboard OAuth settings component (§9)** is new UI work (P1),
  not a preservation. The 5.4 design lists the "Connect Google"
  button as an operator nice-to-have, not a security requirement.

## Also confirmed from the code (for the implementer)

- Scopes today: `gmail.compose` + `calendar.events`,
  `access_type=offline`, `prompt=consent` always (so Google returns a
  refresh token on every connect in practice).
- `redirect_uri` is currently built from `url.origin` (incoming
  request origin), NOT pinned. The blueprint is right to require
  pinning; Google's own registered-redirect check limits the practical
  risk, but pin it anyway (allowlist: production origin + localhost
  for `wrangler dev`, per the 5.4 design).
- Current callback returns 400 `missing code` on Google denial (no
  `error` param handling). Blueprint §6 step 11 (sanitized denial
  handling) is a correct improvement.
- Refresh token lives in D1 `settings` table, key
  `google_refresh_token`, plaintext. Retain that store (blueprint §7
  agrees); do not invent a parallel credential architecture.
- On success the callback redirects to `/?oauth=ok` even when Google
  omitted the refresh token — minor: after the patch, redirect should
  reflect whether credentials actually changed.

## Decision

- Blueprint saved verbatim as
  `docs/OAUTH-HARDENING-BLUEPRINT-6.0.md` (36.576 byte, ChatGPT
  output, unedited).
- Implementation starts only after the Agentware submission is
  complete AND the operator explicitly authorizes it, per the
  blueprint's own §18 and the standing freeze rules.
- When it starts, the implementer must first resolve corrections
  1–5 above, then follow the blueprint's §18 prompt (audit first,
  no production migration/deploy without separate authorization).
