# Phase 5.3 — B1: OAuth Callback State Review

Review date: 29 Nov 2026. Scope: code reading only (`src/index.ts` OAuth routes, `src/lib/security/*`, repo-wide grep). **No files modified, no production touched, no live Google connection used.**

## Root-cause analysis

### The flow (exactly two routes, `src/index.ts`)

**Start — `src/index.ts:582–596` (`GET /api/oauth/google/start`, public):**
- Checks `GOOGLE_CLIENT_ID` is configured (400 otherwise).
- Builds `redirect_uri` from `url.origin` (`:586`); fixed scopes `gmail.compose` + `calendar.events` (`:592`); `response_type=code`, `access_type=offline`, `prompt=consent` (`:590–594`); 302-redirects to Google.

**Callback — `src/index.ts:597–627` (`GET /api/oauth/google/callback`, public):**
- Reads `code` only (`:600`); 400 if missing. Checks client id/secret configured (`:601`).
- Exchanges the code at `https://oauth2.googleapis.com/token` (`:605–615`); non-OK → 502.
- On success with a refresh token, **upserts it into D1** `settings.google_refresh_token` (`:618–624`), writes audit event `oauth_connected` (`:624`), 302-redirects to `/?oauth=ok` (`:626`).

### What IS checked (good)
- Client credentials configured; `code` present; token exchange server-side (client secret never leaves the Worker); minimal scopes (no `gmail.readonly` — confirmed in `docs/GAP-AUDIT.md:35`); `prompt=consent` + `access_type=offline` (forces refresh-token issuance); refresh token stored server-side in D1, never exposed to the frontend; `oauth_connected` audit event on every overwrite.

### What is NOT checked — the gap
| Check | Status | Evidence |
|---|---|---|
| State generation | **Absent** | Start route never creates a state value. No `crypto.randomUUID()` / `getRandomValues` anywhere in `src/` (only crypto use in src is `crypto.subtle.digest` in `src/lib/security/audit-chain.ts:12`). No `state` param is sent to Google. |
| State storage | **Absent** | Nothing stored anywhere — no D1 row, no cookie, no in-memory map. Repo-wide grep for `oauth`/`state`/`nonce`/`csrf` finds only the two routes. |
| Callback validation | **Absent** | Callback never reads `state` — `url.searchParams.get('state')` does not exist in the file. **Any valid `code` from anyone is accepted.** |
| Expiration | **Absent** | Nothing to expire. Only time bound is Google's own ~10-min code expiry, not the app's. |
| One-time usage | **Not enforced by the app** | The Google code is one-time per Google, but the app places no constraint on the callback itself. |
| Session binding | **Absent** | No cookie, no session, no binding between the browser that started the flow and the browser that completes it. |
| CSRF protection | **None** | The callback is a public, unauthenticated GET that performs a privileged state change (overwriting the Google refresh token) with no anti-CSRF token. |
| Redirect validation | **Weak (minor)** | `redirect_uri` is reconstructed from `url.origin` (request Host) in both routes (`:586`, `:604`, `:626`) instead of a pinned value; no allowlist. In practice the Worker only answers on its own origin(s), so this is a hardening note, not the main hole. |

The start route is deliberately public (`docs/SECURITY.md:15` lists OAuth start/callback as "Public… the callback exchanges a one-time Google code server-side"). The dashboard has **no "Connect Google" button** (no google/oauth link in `public/index.html`); the operator visits the start URL manually (`README.md:606`, `AGENT.md:81`).

### Attack scenario (login CSRF / OAuth account-binding CSRF, CWE-352)
1. Attacker visits `/api/oauth/google/start` themselves (public), consents with **their own** Google account, receives an authorization code for their account.
2. Attacker sends the operator a crafted link: `https://inboxpilot.fahriannor07.workers.dev/api/oauth/google/callback?code=<attacker-code>`.
3. Operator clicks it. The Worker exchanges the code (valid, one-time, issued for this client_id — Google does not bind the code to the browser that started the flow) and **overwrites `settings.google_refresh_token` with the attacker's token** (upsert, `:618–624`).
4. Impact: in live mode, the agent's Gmail/Calendar operations (`src/lib/exec/adapters.ts:refreshAccessToken`, ~line 231+) now act on the **attacker's** Google account. Drafts created from the victim's inbox tasks (`gmail.compose` scope) land in the attacker's Gmail drafts — task content (subjects, bodies, attendees, meeting details) leaks to the attacker. Calendar events land in the attacker's calendar. The victim's own Google account is silently disconnected, and operations still succeed, so nothing visibly breaks. In sandbox mode the impact is limited to a poisoned stored token that takes effect when the operator switches to live.
- **Preconditions:** operator clicks a crafted link; attacker has a Google account. No timing constraint on the app side.
- **Severity: Medium.** Real CSRF with a concrete exfiltration path, but it needs operator interaction and only matters in live mode; single-operator app; the flow is used rarely (once per consent/re-consent).

## Minimal patch proposal (for Phase 5.4, post-freeze)

**Design: `state` + HttpOnly cookie double-submit, plus a server-side single-use record in the existing `settings` table (no migration).**

Why cookie binding and not just a server-side global state: a global server-side state alone does **not** stop this attack — the attacker can initiate the flow themselves and read the state value out of their own browser's Google redirect URL, then include it in the crafted callback link. The state must be bound to the initiating browser. The cookie does that with zero dashboard changes and no admin-gate change to the start route (a top-level navigation cannot carry a Bearer token, so gating start would break the documented manual flow).

**Exact changes — all in `src/index.ts`, plus tests (no other files):**

a) **New helpers** — new small module `src/lib/security/oauth.ts` (~40 lines), unit-testable:
- `newOAuthState(): string` — `crypto.randomUUID()` (available in Workers).
- `setStateCookie(headers, state)` — `oauth_state=<state>; HttpOnly; Secure; SameSite=Lax; Path=/api/oauth/google; Max-Age=600`.
- `readStateCookie(req): string | null` — parse the `Cookie` header.
- `clearStateCookie(headers)` — `Max-Age=0`. (`SameSite=Lax` permits the cookie on the top-level Google→Worker redirect navigation.)

b) **Start route (`:582–596`):** generate state; store server-side via the existing settings upsert pattern (`INSERT INTO settings (key, value) VALUES ('oauth_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, value = JSON `{state, created_at}`); add `auth.searchParams.set('state', state)`; return the 302 with the `Set-Cookie` header.

c) **Callback route (`:597–627`), before the token exchange:** read `state` param; missing → `err('missing state', 400)` + audit `oauth_state_missing`; read cookie state; missing → same 400; constant-time compare param vs cookie (reuse `safeEqual` from `src/lib/security/admin.ts`) **and** against the stored settings record; any mismatch → `err('invalid state', 403)` + audit `oauth_state_mismatch`; expiry: stored `created_at` older than 10 min → `err('expired state', 403)` + audit `oauth_state_expired`; one-time use: `DELETE FROM settings WHERE key = 'oauth_state'` + clear the cookie **before** the token exchange (consume-then-exchange); only then proceed with the existing code exchange, unchanged. Never log the state value itself.

d) **Docs (one line each):** update the OAuth row in `docs/SECURITY.md` and the flow note in `README.md`/`AGENT.md`.

**Deliberately NOT changed:** scopes, `redirect_uri` construction, token exchange, refresh-token storage, live adapters, dashboard (no new button needed), no new migration, no admin-gating of start.

**Alternatives considered and rejected:**
- Gate `/api/oauth/google/start` behind `adminGate` — breaks the documented manual flow unless the dashboard is changed to fetch-then-navigate; more churn for no additional security over cookie binding.
- Server-side-only state (no cookie) — insufficient (attacker harvests the state from their own flow).

## Required test cases (add to `test/security.test.mjs`)
Harness already supports everything needed (FakeD1 settings Map; `callNoAuth()`/`callRaw()`; `globalThis.fetch` stub pattern from `test/adversarial.test.mjs`). Setup helper: stub `fetch` to return `{ok: true, json: async () => ({refresh_token: '1//new-token'})}` and count invocations; `startFlow(env)` helper calls `GET /api/oauth/google/start` and extracts `state` from the redirect `Location` and the `Set-Cookie` header.
1. **State mismatch** — start a flow; callback with `code=<valid>&state=<fresh random UUID>` (wrong value, correct cookie). Assert: **403**; `settings.google_refresh_token` unchanged; token endpoint **never called** (stub count 0).
2. **Expired state** — start a flow; backdate the stored record directly (11 min ago); callback with correct state + cookie. Assert: **403** (expired); refresh token unchanged; token endpoint never called.
3. **Replay** — start a flow; complete the callback once successfully (assert 302 to `/?oauth=ok` and refresh token stored — also the positive control); call the callback a **second time** with the same code + state + cookie. Assert: **403** (state consumed); token endpoint called **exactly once**.
4. **Missing state** — callback with `code=<valid>` and **no** `state` param and no cookie. Assert: **400**; refresh token unchanged; token endpoint never called. (Second block: state param present but cookie missing → 400/403.)

## Verdict: DOCUMENT-ONLY — do not patch before the submission freeze
- The risk is real (Medium, CWE-352) but exploitation requires operator interaction **and** live mode for impact; the instance runs in sandbox mode by default and the flow is used rarely.
- The patch touches the **only path that writes `google_refresh_token`** — the one working live Google connection. Any bug in the new validation (cookie parsing in the Workers runtime, `Set-Cookie` handling on the 302, `SameSite=Lax` behaviour on the Google→Worker redirect, FakeD1-vs-real-D1 differences) would break re-consent entirely, and there is no time to re-verify the live E2E flow (real Calendar event + Gmail draft) before the freeze (Tue 1 Dec 2026 02:00 WITA; owner target Mon 30 Nov). A broken OAuth callback would be worse than the current gap.
- **Mitigations adequate for the window (documented in `docs/SECURITY.md`):**
  - Operator rule: never open an `/api/oauth/google/callback` link sent by anyone; only complete the flow by visiting `/api/oauth/google/start` yourself.
  - Detection: every token overwrite writes an `oauth_connected` audit event — any such event the operator did not just trigger means the token was replaced; re-run the flow yourself to restore it (upsert overwrites).
- **Post-freeze (Phase 5.4):** implement the minimal patch above + the 4 tests, then re-run the live E2E to prove the connection still works. Minor follow-up (not part of this patch): pin `redirect_uri` to a fixed value instead of deriving it from `url.origin`.
