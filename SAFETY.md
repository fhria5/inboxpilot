# InboxPilot — Safety

How InboxPilot stays safe while it runs unattended. The full model is in
`docs/SECURITY.md`; this file is the short version judges can read in
two minutes.

## What the agent can and cannot do

- **It never sends email.** The agent prepares drafts only
  (`gmail.compose` scope). Nothing leaves the account without a human
  pressing send elsewhere.
- **Writes need a human.** Every write (create a calendar event, prepare
  a draft) requires one human approval: bound to the exact plan payload,
  24-hour expiry, one-time use. Email content can never approve itself.
- **Default-deny policy engine.** Every planned step is evaluated by a
  deterministic policy before it runs. Reads are allowed; writes need
  approval; unknown tools are denied. Policy decisions are logged.
- **Email is untrusted data.** Ingested email can never change the
  agent's instructions. Injected instructions are quarantined
  (`security_events`, `injection` type) and the affected task is
  blocked, not executed.

## Kill switches (safety bonus: 2 scopes)

Two independent scopes, both readable only with the admin token and
flippable only by the token holder:
- **Account scope** — stops new tasks from being created.
- **Execution scope** — blocks new side effects, even mid-run.

Status is shown on the dashboard at all times; the switches are
NONAKTIF by default. See `src/lib/security/killswitch.ts`.

## Authentication (fail closed)

- `ADMIN_TOKEN` is required for all 16 previously-public GET endpoints
  and every admin mutation, in every mode. No token = 401, in sandbox
  and in live mode. Constant-time comparison; auth failures are logged
  (D1-gated sampling: first failure per action per 10-minute window —
  see `docs/SECURITY-REVIEW-5.3-B2.md`).
- The public `/api/health` endpoint returns only `{ ok, service, time,
  mode, admin_configured }`.
- Dashboard login: token entered in the header, kept in browser memory
  only, never in localStorage.

## Audit trail (tamper-evident)

- Every task transition, action, approval and verification is written
  to a hash-linked audit chain (each entry's `event_hash` covers the
  previous entry's hash). Verify any time with
  `GET /api/audit/verify` — it reports exactly what was checked.
- Legacy rows from before the chain are counted separately, never
  silently marked verified.
- A real export of the live chain is in `traces/` (latest 100 entries,
  29 Nov 2026).

## Monitoring

- `GET /api/metrics` (token required): task/action counts by status,
  unverified actions, retries, security rejections, pending approvals,
  workflow errors, kill-switch state, security-event total, audit
  totals. Every failed auth attempt is a `security_events` row;
  retention policy recommendation:
  `docs/SECURITY-EVENTS-RETENTION-5.4.md`.

## Modes

- **Sandbox (default, `EXECUTION_MODE=sandbox`):** calendar and draft
  operations run against an in-Worker store. No real Google writes.
  This is the mode the demo video uses and the mode judges should use
  first.
- **Live:** real Google Calendar events + Gmail drafts, only after the
  operator connects Google OAuth and flips the mode. The live E2E run
  (real event + real draft, read-back verified) is documented in
  `docs/AUDIT.md`.

## Known residual risks (honest)

- **OAuth callback state (CWE-352, Medium):** the Google OAuth callback
  accepts any valid code without `state` validation. Documented in
  `docs/SECURITY-REVIEW-5.3-B1.md` with a full hardening design in
  `docs/OAUTH-HARDENING-DESIGN-5.4.md` (patch deferred to post-freeze,
  Phase 5.4+). Mitigation in force: never open a callback link sent by
  anyone; any `oauth_connected` audit event the operator did not just
  trigger means the token was replaced — re-run the flow to restore it.
- **No `security_events` retention policy yet** — recommendation written
  (`docs/SECURITY-EVENTS-RETENTION-5.4.md`), implementation is a Phase 6
  item. No automatic deletion exists.
- **No Gmail inbox polling** — ingest is manual/API. The agent does not
  watch the inbox on its own (a known gap, `docs/GAP-AUDIT.md`).

## Secrets

No secrets are committed to this repository. All credentials are set
via `wrangler secret put` (see `.env.example` for the list). A committed
secret is a disqualification — and a real one.
