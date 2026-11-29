# INBOXPILOT --- PHASE 6.0

## OAuth Security Hardening --- Technical Blueprint & Implementation Specification

**Status:** DESIGN APPROVED / IMPLEMENTATION DEFERRED\
**Project:** InboxPilot\
**Platform:** Cloudflare Workers + D1\
**Scope:** Google OAuth CSRF and account-binding protection\
**Priority:** P0 Security\
**Current milestone:** Agentware submission freeze\
**Implementation authorization:** Not granted

------------------------------------------------------------------------

# 1. Executive Summary

## Problem

The existing Google OAuth callback:

`GET /api/oauth/google/callback`

accepts a valid Google authorization code without validating a
corresponding OAuth state transaction.

Missing protections include:

-   State generation.
-   State storage and validation.
-   Browser/session binding.
-   Expiration.
-   One-time consumption.
-   Replay protection.

This creates an OAuth login/account-binding CSRF vulnerability
(CWE-352).

An attacker could potentially trick an administrator into opening a
crafted callback URL associated with the attacker's Google authorization
flow. If accepted, the application could replace its stored Google
refresh token.

The potential consequence is that subsequent Gmail draft and Google
Calendar operations could run against an unintended Google account.

## Security objective

A Google authorization callback must only be accepted when all
conditions are satisfied:

1.  OAuth flow was initiated by an authenticated InboxPilot
    administrator.
2.  A cryptographically random state was generated.
3.  The state matches the initiating browser's HttpOnly cookie.
4.  The state exists in D1.
5.  The transaction has not expired.
6.  The transaction has not previously been consumed.
7.  The transaction purpose matches Google account connection.
8.  The Google authorization code exchange succeeds.
9.  The resulting token response passes validation.
10. The token update is performed safely without overwriting a valid
    token with an absent or invalid refresh token.

Failure of any required security check must prevent token replacement.

------------------------------------------------------------------------

# 2. Scope and Non-Goals

## In scope

-   OAuth state generation.
-   Browser binding.
-   Secure cookie handling.
-   D1 state transaction storage.
-   State expiration.
-   Atomic single-use consumption.
-   Callback validation.
-   OAuth error callback validation.
-   Google token exchange safeguards.
-   Refresh-token persistence safeguards.
-   OAuth connection status UI.
-   Audit events and security logging.
-   Automated tests.
-   Deployment and rollback procedures.

## Explicitly out of scope

-   Inbox polling.
-   Gmail ingestion automation.
-   New agent capabilities.
-   New task types.
-   Changes to task planning or execution.
-   Changes to the approval architecture.
-   Multi-user SaaS architecture.
-   New subscription or billing features.
-   Replacing Gemini.
-   Changing the default sandbox execution mode.
-   Rebuilding the dashboard.
-   Changing the Agentware pitch or submission.

The objective is to secure the existing Google OAuth integration, not
expand the product scope.

------------------------------------------------------------------------

# 3. Target Architecture

``` text
                ADMINISTRATOR
                     |
                     v
             InboxPilot Dashboard
                     |
                     | ADMIN_TOKEN
                     v
          GET /api/oauth/google/start
                     |
          Authenticate administrator
                     |
          Generate random OAuth state
          Generate browser binding
          Generate PKCE verifier
                     |
             +-------+-------+
             |               |
             v               v
       Cloudflare D1    Secure Cookie
       Store hashes     HttpOnly
       and transaction  Secure
                        SameSite=Lax
             |               |
             +-------+-------+
                     |
                     v
                Google OAuth
                     |
                     | Redirect
                     v
          GET /api/oauth/google/callback
                     |
          Validate state cookie
          Validate D1 transaction
          Validate expiry
          Validate browser binding
          Atomically consume state
                     |
                     v
             Google Token Exchange
                     |
          Validate token response
          Preserve existing refresh
          token when no new one exists
                     |
                     v
              Secure Token Store
                     |
                     v
              Audit + Status
                     |
                     v
              Dashboard Updated
```

## Cloudflare components

  -----------------------------------------------------------------------
  Component                           Responsibility
  ----------------------------------- -----------------------------------
  Workers                             OAuth endpoints and validation

  D1                                  OAuth state transaction storage

  Worker Secrets                      Google OAuth client secret and
                                      encryption key if required

  Workers Static Assets               Existing dashboard

  Google OAuth                        Authorization and token exchange

  Existing token storage              Preserve current storage
                                      architecture
  -----------------------------------------------------------------------

Do not introduce Redis, VPS, Docker, external session services, or
another database.

------------------------------------------------------------------------

# 4. OAuth Security Protocol

## 4.1 OAuth initiation

Endpoint:

`GET /api/oauth/google/start`

Requirements:

-   Require existing InboxPilot admin authentication.
-   Never expose the Google client secret.
-   Generate state using `crypto.getRandomValues()`.
-   State must contain at least 256 bits of cryptographic randomness.
-   Use base64url encoding without padding.
-   Generate a separate browser-binding secret.
-   Generate a PKCE verifier and S256 challenge if supported by the
    existing Google OAuth client implementation.
-   Store only hashes of state and browser binding in D1.
-   Never store the raw state in D1.

Suggested generation:

``` typescript
function randomBase64Url(bytes = 32): string {
  const data = crypto.getRandomValues(
    new Uint8Array(bytes)
  );

  let binary = "";

  for (const byte of data) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\\+/g, "-")
    .replace(/\\//g, "_")
    .replace(/=+$/, "");
}
```

Hash helper:

``` typescript
async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    data
  );

  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}
```

Do not replace cryptographic randomness with `Math.random()`.

## 4.2 Browser binding cookie

Cookie name:

`__Host-ip_oauth_state`

Cookie attributes:

``` text
HttpOnly
Secure
SameSite=Lax
Path=/
Max-Age=600
```

Do not set a Domain attribute.

Cookie value:

The raw random state generated for this authorization transaction.

Why this works:

An attacker can construct a callback URL containing their own state, but
cannot ordinarily cause the victim's browser to possess the matching
host-only HttpOnly state cookie.

The callback must validate both:

-   State from the Google callback query.
-   State from the initiating browser cookie.

Use a constant-time comparison helper for comparing the supplied values.

For the first implementation, support one active Google authorization
flow per browser. The UI must prevent duplicate connection attempts
while a flow is pending.

If concurrent OAuth tabs become a real requirement, design a separate
transaction-specific cookie scheme. Do not silently weaken browser
binding.

## 4.3 D1 transaction

Store:

-   SHA-256 state hash.
-   SHA-256 browser-binding hash.
-   Purpose.
-   Creation timestamp.
-   Expiration timestamp.
-   Consumption timestamp.

Suggested lifetime: 10 minutes.

Purpose:

`google_connect`

The state transaction must not be reusable for any other OAuth purpose.

## 4.4 Google authorization URL

Keep the existing Google OAuth scopes unchanged.

Required parameters:

``` text
response_type=code
client_id=<configured client ID>
redirect_uri=<pinned callback URI>
scope=<existing approved scopes>
state=<random state>
access_type=offline
code_challenge=<PKCE challenge>
code_challenge_method=S256
```

Use `prompt=consent` only when the existing reconnect or re-consent
behavior requires it.

Do not expand Gmail or Calendar scopes during this security patch.

Never construct the redirect URI from the incoming Host header or an
untrusted forwarded header.

Use a configured, pinned callback URI.

------------------------------------------------------------------------

# 5. D1 Migration

Migration file:

`migrations/0005_oauth_state_security.sql`

Proposed additive schema:

``` sql
CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY,
    browser_binding_hash TEXT NOT NULL,
    purpose TEXT NOT NULL
        CHECK (purpose = 'google_connect'),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
);

CREATE INDEX IF NOT EXISTS
idx_oauth_states_expires_at
ON oauth_states(expires_at);
```

Optional future fields for PKCE:

``` sql
ALTER TABLE oauth_states
ADD COLUMN pkce_verifier_ciphertext TEXT;
```

If PKCE is implemented, the verifier must be encrypted before
persistence using a dedicated Worker secret and authenticated encryption
such as AES-GCM.

Never store a raw PKCE verifier in plaintext D1.

The encryption key must not be the Google client secret.

If the existing implementation can safely maintain the verifier in a
separate HttpOnly transaction cookie, that is also possible, but it must
be independently validated and must not weaken transaction binding.

### Migration rules

-   Additive only.
-   Do not drop or rename existing tables.
-   Do not modify existing task, approval, execution, or audit schemas.
-   Do not rewrite existing Google token storage.
-   Do not run migrations during the submission freeze.
-   Verify migration compatibility with the current production D1
    database before deployment.

------------------------------------------------------------------------

# 6. Callback Validation Algorithm

Endpoint:

`GET /api/oauth/google/callback`

The callback is a browser redirect and cannot depend on the admin token
being resent as an HTTP header.

Browser binding is therefore mandatory.

## Validation sequence

1.  Read `state` from the callback query.
2.  Read the state cookie.
3.  Reject missing, malformed, or oversized state.
4.  Constant-time compare query state and cookie state.
5.  Hash the supplied state.
6.  Fetch the matching unexpired transaction from D1.
7.  Validate purpose.
8.  Hash the browser cookie state and compare against the stored
    browser-binding hash.
9.  Atomically consume the transaction.
10. Clear the browser cookie.
11. If Google returned an OAuth error, record a sanitized failure and
    stop.
12. If Google returned an authorization code, exchange it with Google's
    token endpoint.
13. Validate the token response.
14. Persist the new token safely.
15. Write a sanitized audit event.
16. Redirect to a fixed dashboard URL.

Important: the state must be consumed before token exchange to prevent
concurrent callback replay.

### Atomic consumption

Use a conditional SQL update:

``` sql
UPDATE oauth_states
SET consumed_at = ?
WHERE state_hash = ?
  AND purpose = 'google_connect'
  AND consumed_at IS NULL
  AND expires_at > ?
RETURNING state_hash, purpose, expires_at;
```

Only a callback receiving exactly one returned transaction may proceed.

Two simultaneous callback requests must not both succeed.

The implementation must verify that the D1 driver and deployed SQLite
compatibility support the chosen `RETURNING` behavior. If not, implement
an equivalent atomic conditional update using D1's supported
transactional/batch mechanism.

Never implement consumption as:

``` text
SELECT
then
UPDATE
```

without a conditional atomic write.

### Error handling

  Condition                  Expected behavior
  -------------------------- -----------------------------
  Missing state              Reject
  Missing cookie             Reject
  State mismatch             Reject
  Unknown state              Reject
  Expired state              Reject
  Already consumed           Reject
  Wrong purpose              Reject
  Browser binding mismatch   Reject
  Google denied consent      Reject safely
  Token exchange failure     Do not replace stored token
  Invalid token response     Do not replace stored token
  Database failure           Fail closed

Use generic user-facing error messages. Do not expose internal
validation details or Google authorization codes.

------------------------------------------------------------------------

# 7. Google Token Persistence

This is a critical part of the fix.

A successful OAuth callback must not automatically mean that the stored
Google credentials should be overwritten.

## Requirements

-   Exchange the authorization code only after state validation and
    consumption.
-   Use the exact configured redirect URI.
-   Use the PKCE verifier when PKCE is enabled.
-   Validate the token endpoint response.
-   Verify required granted scopes.
-   If an ID token is used for account identity, validate its signature,
    issuer, audience, expiry, and nonce where applicable.
-   Do not log access tokens, refresh tokens, authorization codes, or ID
    tokens.
-   Do not expose tokens to dashboard JavaScript.

## Refresh-token preservation

Google may omit `refresh_token` from subsequent authorization responses.

Therefore:

``` typescript
if (tokenResponse.refresh_token) {
  await persistNewRefreshToken(
    tokenResponse.refresh_token
  );
} else {
  // Preserve existing refresh token.
}
```

Do not overwrite a valid existing refresh token with `null`, an empty
string, or an absent property.

If the existing token storage mechanism is D1, Worker secrets, or
another established store, retain it rather than introducing a parallel
credential architecture.

## Safe replacement

Only replace the existing refresh token after:

1.  State validation succeeds.
2.  Transaction consumption succeeds.
3.  Google token exchange succeeds.
4.  Token response validation succeeds.
5.  Required scopes are confirmed.
6.  Any configured Google account identity checks pass.

Where the existing architecture supports it, update the credential and
related account metadata atomically.

If Google returns a different account identity, do not silently switch
accounts. Require explicit reconnect confirmation or reject the
replacement according to the existing single-account product policy.

------------------------------------------------------------------------

# 8. API Specification

Preserve existing route naming wherever possible.

## A. Start authorization

`GET /api/oauth/google/start`

Authentication: required.

Success:

-   Creates OAuth transaction.
-   Sets secure state cookie.
-   Returns redirect to Google authorization.

Failure:

-   401 if administrator is unauthenticated.
-   429 if rate limited.
-   500/503 if transaction storage is unavailable.

Do not return raw state to dashboard JavaScript unless the existing
OAuth implementation absolutely requires it.

Prefer an HTTP redirect handled by the browser.

## B. OAuth callback

`GET /api/oauth/google/callback`

Authentication: browser transaction binding required.

Success:

-   Token exchange completed.
-   Credentials safely persisted.
-   Sanitized audit event recorded.
-   Redirect to fixed dashboard URL.

Failure:

-   No credential replacement.
-   Cookie cleared when appropriate.
-   Sanitized security event recorded.
-   Redirect to fixed error status page or return a safe error response.

## C. Connection status

Preserve the existing status endpoint.

It should report only non-sensitive information:

``` json
{
  "connected": true,
  "provider": "google",
  "scopes": ["existing-approved-scopes"],
  "status": "connected"
}
```

Never return:

-   Access token.
-   Refresh token.
-   Client secret.
-   OAuth state.
-   PKCE verifier.

## D. Disconnect

Do not add a new disconnect API unless the existing product already has
one.

If one exists, preserve its current semantics and apply the existing
admin authentication requirements.

------------------------------------------------------------------------

# 9. Dashboard UI

Keep the existing InboxPilot visual identity and dashboard architecture.

Do not redesign the application.

## OAuth settings component

Show:

-   Google connection status.
-   Connected/disconnected state.
-   Connect Google button.
-   Reconnect action if applicable.
-   Last successful connection time, if already available.
-   Safe error state.

### States

**Disconnected**

Button: Connect Google

**Connecting**

Button disabled.

Message: Redirecting to Google authorization...

**Connected**

Display: Google account connected.

**Authorization rejected**

Display: Google authorization was not completed. No credential changes
were made.

**Security validation failed**

Display: Authorization could not be verified. Restart the connection
process.

**Temporary service error**

Display: Google connection could not be completed. Try again.

Do not display raw exception messages, OAuth state, authorization codes,
or tokens.

### UI security

-   Use the existing admin token handling.
-   Do not persist admin tokens in localStorage.
-   Do not persist OAuth state in localStorage or sessionStorage.
-   Do not use client-side JavaScript as the security boundary.
-   All validation remains server-side.

------------------------------------------------------------------------

# 10. Audit and Security Events

Use existing audit and security-event infrastructure.

Suggested event names:

  Event                         Meaning
  ----------------------------- ----------------------------------
  oauth_state_created           Authorization initiated
  oauth_state_rejected          State validation failed
  oauth_state_expired           Expired transaction
  oauth_state_replayed          Previously consumed transaction
  oauth_callback_denied         Callback rejected
  oauth_token_exchange_failed   Google token exchange failed
  oauth_token_updated           Credentials successfully updated
  oauth_connection_verified     Connection status confirmed

Events must include:

-   Timestamp.
-   Event type.
-   Sanitized outcome.
-   Correlation ID where available.

Never include:

-   Authorization code.
-   Raw state.
-   Cookie value.
-   PKCE verifier.
-   Access token.
-   Refresh token.
-   Client secret.

Preserve the existing tamper-evident audit chain.

Do not call it tamper-proof.

------------------------------------------------------------------------

# 11. Security Controls

  -----------------------------------------------------------------------
  Control                             Required
  ----------------------------------- -----------------------------------
  Cryptographic state generation      Yes

  SHA-256 state hash in D1            Yes

  HttpOnly cookie                     Yes

  Secure cookie                       Yes

  SameSite=Lax                        Yes

  Path=/                              Yes

  No Domain attribute                 Yes

  10-minute expiration                Yes

  Constant-time state comparison      Yes

  Browser binding                     Yes

  Atomic single-use consumption       Yes

  Callback replay prevention          Yes

  Fixed redirect URI                  Yes

  OAuth code/token log redaction      Yes

  Refresh-token preservation          Yes

  Fail-closed D1 errors               Yes

  Existing admin authentication       Yes

  PKCE S256                           Required where supported by the
                                      current OAuth client flow

  Scope minimization                  Yes
  -----------------------------------------------------------------------

### Rate limiting

Apply the existing Cloudflare rate-limiting strategy to OAuth initiation
and callback abuse.

Do not introduce a new third-party rate-limit service.

Rate limits must not replace state validation.

### Cookie clearing

Clear the state cookie on:

-   Successful callback.
-   Rejected callback.
-   Expired transaction where the browser cookie is available.
-   Explicit cancellation or restart where supported.

Use the same cookie attributes when clearing the cookie.

### D1 cleanup

Expired state rows may be deleted after a retention period.

Recommended cleanup:

-   Remove expired consumed transactions.
-   Remove expired unused transactions after a short diagnostic window.
-   Never delete active unexpired transactions.
-   Cleanup failures must not cause OAuth validation to fail open.

A scheduled cleanup Worker is optional. Do not add a new scheduled job
merely for this patch if a simple bounded cleanup during OAuth
initiation is sufficient.

------------------------------------------------------------------------

# 12. Test Plan

All tests must run in an isolated test environment.

Never use production Google credentials for automated adversarial tests.

## Unit tests

1.  State generation uses cryptographic randomness.
2.  State hashes are deterministic.
3.  State comparison rejects mismatches.
4.  Cookie parsing handles malformed cookies.
5.  Expiration is enforced.
6.  Purpose is enforced.
7.  Refresh-token preservation works.
8.  Token secrets are redacted from logs.

## Integration tests

9.  Valid OAuth initiation creates a D1 transaction.
10. Valid callback consumes the transaction.
11. Missing state is rejected.
12. Missing cookie is rejected.
13. Mismatched state is rejected.
14. Unknown state is rejected.
15. Expired state is rejected.
16. Replayed state is rejected.
17. Wrong purpose is rejected.
18. Browser-binding mismatch is rejected.
19. OAuth denial is safely handled.
20. Google token exchange failure preserves existing credentials.
21. Invalid token response preserves existing credentials.
22. Missing refresh token preserves existing credentials.
23. Successful token response updates credentials.
24. D1 failure rejects the callback.
25. Two concurrent callbacks cannot both consume one transaction.

## Security regression tests

26. A crafted attacker callback cannot replace the stored Google refresh
    token.
27. A callback from another browser cannot consume the transaction.
28. A callback with a replayed state cannot replace credentials.
29. OAuth codes and tokens never appear in application logs.
30. Callback redirects cannot be controlled by an attacker.

Target: at least 30 tests, with all security regression cases passing.

------------------------------------------------------------------------

# 13. Acceptance Criteria

The patch is accepted only when all conditions below are true.

### Functional

-   [ ] Existing Google connection flow still works.
-   [ ] Dashboard accurately reports connection state.
-   [ ] Existing Gmail and Calendar functionality remains intact.
-   [ ] Existing scopes remain unchanged.
-   [ ] No new product feature has been introduced.

### Security

-   [ ] State is generated using cryptographic randomness.
-   [ ] Raw state is not stored in D1.
-   [ ] Browser binding is enforced.
-   [ ] State expires after 10 minutes.
-   [ ] State can only be consumed once.
-   [ ] Concurrent replay is rejected.
-   [ ] OAuth callback failures never replace credentials.
-   [ ] Existing refresh token is preserved if Google omits a new one.
-   [ ] No secrets appear in logs or API responses.
-   [ ] D1 failures are fail-closed.
-   [ ] Redirect URI is pinned.

### Regression

-   [ ] Existing test suite passes.
-   [ ] TypeScript compilation passes.
-   [ ] Existing D1 data remains intact.
-   [ ] Sandbox mode remains the default.
-   [ ] Existing approval and execution safeguards remain unchanged.
-   [ ] No automatic Gmail sending is introduced.
-   [ ] No inbox polling is introduced.

### Deployment

-   [ ] Migration applied only to the intended D1 database.
-   [ ] Worker deployed successfully.
-   [ ] OAuth connect flow tested using an authorized Google test
    account.
-   [ ] Calendar test operation verified.
-   [ ] Gmail draft test operation verified.
-   [ ] Existing kill switches remain operational.
-   [ ] Rollback procedure documented.
-   [ ] Production health endpoint returns 200.

------------------------------------------------------------------------

# 14. Deployment Strategy

Do not deploy directly to production.

Recommended sequence:

**Stage 1 --- Local implementation**

-   Implement migration.
-   Implement OAuth transaction helper.
-   Implement callback validation.
-   Implement token persistence protection.
-   Add tests.
-   Run existing test suite.

**Stage 2 --- Preview environment**

-   Apply migration to isolated D1.
-   Configure preview Worker secrets.
-   Test Google OAuth with a dedicated test account.
-   Execute adversarial tests.
-   Verify no credentials are leaked.

**Stage 3 --- Production preparation**

-   Back up relevant D1 data.
-   Confirm production Google OAuth redirect URI.
-   Confirm current refresh-token availability.
-   Confirm Worker secrets.
-   Confirm rollback version.
-   Confirm migration compatibility.

**Stage 4 --- Production deployment**

-   Apply additive migration.
-   Deploy Worker.
-   Verify health.
-   Verify OAuth initiation.
-   Verify callback.
-   Verify connection status.
-   Perform one controlled live Gmail draft and Calendar test.
-   Read back and independently verify both side effects.

**Stage 5 --- Security verification**

-   Test state replay.
-   Test cross-browser callback.
-   Test expired transaction.
-   Test missing cookie.
-   Test Google authorization denial.
-   Confirm old refresh token is not overwritten by failed attempts.

Never disable OAuth validation as a rollback shortcut.

If a regression occurs, restore the previous Worker version only under a
controlled incident decision, and restrict Google reconnection until the
issue is fixed. Do not leave an unvalidated callback exposed.

------------------------------------------------------------------------

# 15. Rollback Strategy

The migration is additive and should not require destructive schema
changes.

Rollback:

1.  Preserve the new D1 table and its evidence.
2.  Restore the previous Worker version if necessary.
3.  Restrict or temporarily disable Google reconnect functionality if
    the old callback vulnerability would otherwise be re-exposed.
4.  Do not delete existing Google credentials.
5.  Do not overwrite the refresh token with a placeholder.
6.  Record the incident in the audit trail.
7.  Fix and retest before re-enabling OAuth connection.

A rollback must not silently restore an insecure OAuth flow for normal
use.

------------------------------------------------------------------------

# 16. Implementation Order

  Step   Deliverable                        Priority
  ------ ---------------------------------- ----------
  1      Repository and OAuth flow audit    P0
  2      D1 migration 0005                  P0
  3      Crypto and state helpers           P0
  4      OAuth initiation changes           P0
  5      Callback validation                P0
  6      Atomic state consumption           P0
  7      Token persistence protection       P0
  8      Audit and error handling           P0
  9      Dashboard connection states        P1
  10     Automated security tests           P0
  11     Preview integration tests          P0
  12     Controlled production deployment   P0

------------------------------------------------------------------------

# 17. Definition of Done

InboxPilot OAuth hardening is complete when:

-   A legitimate administrator can connect Google successfully.
-   A callback from another browser is rejected.
-   An expired callback is rejected.
-   A replayed callback is rejected.
-   Concurrent callback replay is rejected.
-   An invalid callback cannot replace existing Google credentials.
-   Existing Gmail and Calendar functionality remains operational.
-   All security regression tests pass.
-   The implementation is documented.
-   Production deployment is verified.

**The most important success criterion: an attacker must not be able to
replace InboxPilot's Google refresh token by tricking an administrator
into opening a crafted OAuth callback.**

------------------------------------------------------------------------

# 18. AI CODING AGENT --- IMPLEMENTATION PROMPT

Copy the following prompt to the coding agent after the Agentware
submission freeze and explicit authorization.

## TASK: INBOXPILOT PHASE 6.0 --- OAUTH SECURITY HARDENING

You are the senior security engineer responsible for implementing OAuth
hardening in the existing InboxPilot repository.

Repository:

https://github.com/fhria5/inboxpilot

Primary branch:

`phase-5-2-branding-security`

Your task is to fix the existing Google OAuth CSRF/account-binding
vulnerability without changing InboxPilot's product scope.

### A. NON-NEGOTIABLE RULES

1.  Do not rebuild the project.
2.  Do not replace the existing Cloudflare architecture.
3.  Do not introduce a VPS, Docker, Redis, or external database.
4.  Do not modify unrelated agent functionality.
5.  Do not change the Gmail or Calendar scope permissions.
6.  Do not introduce automatic email sending.
7.  Do not introduce inbox polling.
8.  Preserve sandbox mode as the default.
9.  Preserve existing approval requirements.
10. Preserve existing kill switches.
11. Preserve the existing audit-chain implementation.
12. Never expose secrets.
13. Never overwrite a valid refresh token with an absent or invalid
    value.
14. Do not perform destructive migrations.
15. Do not deploy to production without explicit operator authorization.

### B. FIRST: AUDIT THE EXISTING IMPLEMENTATION

Before editing anything:

-   Inspect the current repository and branch.
-   Inspect the OAuth start endpoint.
-   Inspect `GET /api/oauth/google/callback`.
-   Find all Google OAuth configuration.
-   Find the existing refresh-token storage location.
-   Find existing admin authentication middleware.
-   Find existing audit and security-event helpers.
-   Inspect all relevant D1 migrations.
-   Inspect existing tests.
-   Inspect the deployed Worker configuration without revealing secrets.
-   Read:
    -   `docs/SECURITY-REVIEW-5.3-B1.md`
    -   `docs/OAUTH-HARDENING-DESIGN-5.4.md`
    -   `docs/AUDIT.md`
    -   `docs/SECURITY.md`

Do not assume file paths or function names without checking the
repository.

Produce a short audit report before modifying code.

### C. IMPLEMENT THE SECURITY FIX

Implement:

1.  Cryptographically random OAuth state.
2.  SHA-256 state hashing.
3.  Secure browser-binding cookie.
4.  HttpOnly, Secure, SameSite=Lax, Path=/ cookie attributes.
5.  Ten-minute expiration.
6.  Additive D1 migration `0005_oauth_state_security.sql`.
7.  Purpose-bound state transactions.
8.  Atomic one-time state consumption.
9.  Callback replay prevention.
10. Fail-closed database behavior.
11. Pinned redirect URI.
12. Sanitized OAuth error handling.
13. Token-response validation.
14. Safe refresh-token replacement.
15. Preserve existing refresh token when Google omits a new one.
16. PKCE S256 if compatible with the existing Google OAuth flow.
17. Audit events for OAuth lifecycle events.
18. Redaction of codes, states, cookies, verifiers, and tokens.

Never accept a callback merely because it contains a valid Google
authorization code.

### D. CALLBACK SECURITY

The callback must verify:

-   Query state exists.
-   Cookie state exists.
-   Both values match using a constant-time comparison.
-   State hash exists in D1.
-   Purpose is `google_connect`.
-   Transaction is not expired.
-   Browser binding matches.
-   Transaction has not been consumed.
-   Atomic consume succeeds.

Only after these checks may the code exchange occur.

OAuth denial responses must also be validated against the initiating
state.

No callback failure may modify the stored refresh token.

### E. TOKEN STORAGE SAFETY

Inspect the actual existing token-storage architecture before
implementing this section.

Do not invent a new storage architecture.

Ensure:

-   Valid token exchange is required before persistence.
-   Refresh token absence does not erase the old token.
-   Failed token exchange never modifies existing credentials.
-   Secrets never appear in logs, HTML, API responses, or audit entries.
-   Existing Gmail and Calendar consumers continue working.

### F. TESTING

Add at least 30 meaningful tests covering:

-   Valid authorization.
-   Missing state.
-   Missing cookie.
-   Mismatched state.
-   Unknown state.
-   Expired state.
-   Replayed state.
-   Wrong purpose.
-   Browser-binding mismatch.
-   Concurrent callbacks.
-   Google authorization denial.
-   Token exchange failure.
-   Invalid token response.
-   Missing refresh token.
-   Successful refresh-token replacement.
-   D1 failure.
-   Secret redaction.
-   Redirect manipulation.
-   Existing Gmail functionality.
-   Existing Calendar functionality.
-   Existing approval workflow.
-   Existing kill switches.

Do not mock every security boundary away. Include integration tests that
exercise actual D1 transaction behavior.

### G. REGRESSION REQUIREMENTS

Run:

-   Existing test suite.
-   New OAuth security tests.
-   TypeScript compilation.
-   Linting if configured.
-   Migration compatibility tests.
-   Build.

Existing tests must not be deleted or weakened to make the new
implementation pass.

### H. DOCUMENTATION

Update:

-   `docs/SECURITY.md`
-   `docs/AUDIT.md`
-   `README.md` only if necessary.
-   Add `docs/OAUTH-HARDENING-6.0.md`.

Document:

-   Original vulnerability.
-   Implemented protections.
-   D1 migration.
-   OAuth lifecycle.
-   Test evidence.
-   Remaining limitations.
-   Deployment procedure.
-   Rollback procedure.

Do not claim the vulnerability is fixed until the tests and evidence
support that conclusion.

### I. DEPLOYMENT RESTRICTIONS

For the first implementation run:

-   Do not run production migrations.
-   Do not deploy the production Worker.
-   Do not change production secrets.
-   Do not initiate live Google re-consent.
-   Do not replace production credentials.
-   Do not delete existing D1 data.

Stop after implementation, tests, and a preview deployment plan.

Production deployment requires separate explicit operator authorization.

### J. GIT AND REPOSITORY SAFETY

Inspect `scripts/gh_push_branch.py` and its documentation before
interacting with GitHub.

The repository has previously used an API-based push workflow that can
rewrite commit SHAs.

Do not mix ordinary local `git push` or `git pull` with that workflow.

Verify repository contents and branch state before any remote update.

Do not force-push.

Do not modify the submission branch or published submission artifacts
unnecessarily.

### K. FINAL REPORT FORMAT

Return:

1.  Executive summary.
2.  Original vulnerability.
3.  Files changed.
4.  Migration details.
5.  OAuth flow before and after.
6.  Security controls implemented.
7.  Tests added.
8.  Test results.
9.  TypeScript/build results.
10. Regression results.
11. Remaining security risks.
12. Preview deployment readiness.
13. Production deployment blockers.
14. Git commit information.
15. Explicit statement confirming whether production was untouched.

Final verdict must be one of:

-   `IMPLEMENTATION COMPLETE — PREVIEW READY`
-   `IMPLEMENTATION PARTIAL — BLOCKERS REMAIN`
-   `BLOCKED — SECURITY OR REGRESSION FAILURE`

Never report production deployment complete if it was not performed and
verified.

------------------------------------------------------------------------

# END OF BLUEPRINT

**Phase 6.0 objective:** secure the existing Google OAuth integration
without changing the InboxPilot product scope.
