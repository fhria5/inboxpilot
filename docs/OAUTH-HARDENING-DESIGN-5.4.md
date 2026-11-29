# InboxPilot — OAuth Security Hardening Design (Phase 5.4, D1)

Status: **DESIGN ONLY — no code changed, nothing deployed.** Implements the
Phase 5.3 B1 finding (`docs/SECURITY-REVIEW-5.3-B1.md`: OAuth callback
accepts any valid Google `code` with no `state` validation — login CSRF /
account-binding CSRF, CWE-352, Medium). Work on D2–D5 (migration, code,
tests, deploy) starts only after the submission is safe or the operator
confirms the submission is done.

## Root cause (recap)

- `GET /api/oauth/google/start` never creates a `state` value and sends
  none to Google. `GET /api/oauth/google/callback` never reads `state`
  and exchanges any valid `code`, then overwrites
  `settings.google_refresh_token` (D1 upsert). No expiry, no one-time
  use, no session binding, no CSRF protection. An attacker can start the
  flow with their own Google account, then get the operator to click a
  crafted callback link carrying the attacker's code — the Worker swaps
  the stored refresh token to the attacker's account, and live-mode Gmail
  drafts / Calendar events then land in the attacker's account.

## Design

### State generation
- `state = crypto.randomUUID()` (Workers crypto, CSPRNG). 128 bits.
- Never reuse a state value. Never derive it from anything predictable
  (no timestamps, no task ids, no hashes of public data).

### Server-side record (D1, migration `0005_oauth_state_security.sql`)
- Dedicated table `oauth_states` (additive migration, no change to any
  existing table, no touch to `settings.google_refresh_token`):
  - `state_hash TEXT PRIMARY KEY` — SHA-256 hex of the raw state. The
    raw state is NEVER stored; the hash is enough to verify.
  - `expires_at TEXT NOT NULL` — ISO timestamp, `created_at + 600s`.
  - `created_at TEXT NOT NULL` — ISO timestamp.
  - `consumed_at TEXT NULL` — set on first successful validation.
  - `purpose TEXT NOT NULL DEFAULT 'google_oauth'` — future-proofing if
    a second OAuth provider is ever added.
  - Index on `expires_at` (for a future cleanup pass; no automatic
    deletion in this phase).
- Why a table instead of the `settings` key proposed in the B1 review:
  queryable expiry, an explicit consumed flag for atomic single-use,
  no collision with other settings keys, and the record is naturally
  scoped to one flow instead of a single global key that concurrent
  flows would overwrite.

### Cookie binding (session binding)
- On start, the Worker sets: `oauth_state=<raw state>; HttpOnly;
  Secure; SameSite=Lax; Path=/api/oauth/google; Max-Age=600`.
- `SameSite=Lax` permits the cookie on the top-level Google → Worker
  redirect navigation (exactly this case) while blocking cross-site
  subresource use. `HttpOnly` keeps it out of JavaScript; `Secure`
  keeps it off plain HTTP. No `localStorage`, no `sessionStorage` —
  the state never touches web storage.
- The cookie IS the session binding: the callback must present the same
  state value in the URL param AND in the cookie, and the hash of that
  value must match the stored record. A state harvested from the
  attacker's own flow fails because the victim's browser carries a
  different cookie (or none).

### Callback validation (order matters — validate BEFORE any exchange)
1. Read `state` param. Missing → 400 + audit `oauth_state_missing`.
2. Read cookie state. Missing → 400.
3. `SHA-256(param)` vs stored `state_hash`, constant-time compare
   (reuse `safeEqual` from `src/lib/security/admin.ts`); also compare
   against `SHA-256(cookie)`. Any mismatch → 403 + audit
   `oauth_state_mismatch`.
4. Expiry: `expires_at < now` → 403 + audit `oauth_state_expired`.
5. Atomic single-use consumption FIRST, before the token exchange:
   `UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND
   consumed_at IS NULL AND expires_at > ?` — proceed only if exactly
   one row changed. Two parallel callbacks with the same state: the
   second one's UPDATE changes 0 rows → 403 replay. Only after a
   successful consume does the code exchange run.
6. Clear the cookie (`Max-Age=0`) on every callback outcome.
7. Only then exchange the code at `oauth2.googleapis.com/token`
   (unchanged from today), store the refresh token, write
   `oauth_connected`, redirect to `/?oauth=ok`.
8. Never log the `code`, the raw `state`, or any token. Audit events
   carry only the failure kind (`oauth_state_missing` /
   `oauth_state_mismatch` / `oauth_state_expired` / `oauth_state_replay`).

### Redirect validation
- Pin `redirect_uri` to an allowlist instead of deriving it from the
  request Host: the production origin
  (`https://inboxpilot.fahriannor07.workers.dev`) and `http://localhost`
  for `wrangler dev`. Any other origin → 400. This closes the weak
  redirect construction noted in the B1 review.

### What deliberately does NOT change
- Scopes (`gmail.compose` + `calendar.events`), `access_type=offline`,
  `prompt=consent`, token exchange, refresh-token storage in D1,
  live adapters, dashboard (no new button — the operator still visits
  the same start URL), no admin-gating of start (a top-level navigation
  cannot carry a Bearer token).
- No change to the existing Google connection or the stored refresh
  token. Re-consent after the patch uses the same stored token until
  the operator re-runs the flow.

## Migration (D2 sketch — to be written when D2 starts)

```sql
-- 0005_oauth_state_security.sql (additive; no existing table touched)
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL DEFAULT 'google_oauth',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);
```

## Tests (D4 — to be added in `test/security.test.mjs`)

1. Valid state accepted (full flow: start → callback with correct
   state + cookie → 302 to `/?oauth=ok`, refresh token stored).
2. Missing state rejected (400, token endpoint never called).
3. Invalid state rejected (403, token unchanged, token endpoint never
   called).
4. Expired state rejected (403; stored record backdated 11 min).
5. Replayed state rejected (second callback with the same state → 403;
   token endpoint called exactly once).
6. Session mismatch rejected (state param from flow A + cookie from
   flow B → 403).
7. Concurrent callbacks: two parallel callbacks with the same state →
   exactly one succeeds, the other 403.
8. Existing valid OAuth flow still works (test 1 doubles as the
   positive control; plus the pre-existing OAuth behavior is unchanged
   when no state is involved in the start route's other checks).
9. No OAuth code in logs (callback with a code + audit read-back shows
   no code value anywhere).
10. No token leakage in API responses (existing test 23 pattern, plus
    the new OAuth paths).

Harness notes: `FakeD1` needs the `oauth_states` table + the
UPDATE-with-`consumed_at IS NULL` path (its UPDATE handler matches
`col = ?` clauses — verify the multi-clause form works or extend it);
`globalThis.fetch` stub for the token endpoint (pattern from
`test/adversarial.test.mjs`); a `startFlow(env)` helper that extracts
`state` from the redirect `Location` and the `Set-Cookie` header.

## Deployment safety (D5 — gates before any deploy)

- Unit + integration tests pass (`npm test`, target 122/122 with the 10
  new tests) and `npx tsc --noEmit` clean.
- Migration is additive and applies cleanly to a copy of the live
  schema (dry-run against local D1 first).
- Rollback plan: the Worker keeps all versions — rollback is redeploy
  of the previous version (v29, `7d5ab0c5`) via the same KV-chunk route;
  the `oauth_states` table is inert without the new code (old code never
  reads it), so no data rollback is needed. The stored Google refresh
  token is never touched by the patch or the rollback.
- Operator approves the deployment (Cloudflare cards) after reviewing
  the test run.
- After deploy: re-run the live E2E (real Calendar event + Gmail draft,
  read-back verified) to prove the Google connection still works. If
  live E2E cannot be verified, say so explicitly and do not claim the
  connection is proven.

## Open decision (operator, before D2 starts)

- None blocking the design. The only product question: whether the
  start URL stays manual (operator visits it) or gets a dashboard
  "Connect Google" button — the design works either way; the button is
  a nice-to-have, not a security requirement.
