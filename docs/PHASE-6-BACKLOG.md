# InboxPilot — Phase 6 Backlog

Status: **BACKLOG ONLY — nothing here is implemented in Phase 5.4.**
Order follows the Phase 5.4 spec's suggested priorities. Each item is
its own incremental phase with acceptance tests; no big-bang changes.
Nothing here may be started before the Agentware submission is safe
(freeze 1 Dec 2026 02:00 WITA) — and items 1–2 need the operator's
explicit go-ahead after submission.

## 1. OAuth security completion (D2–D5 of the Phase 5.4 design)
- Implement `docs/OAUTH-HARDENING-DESIGN-5.4.md`: migration
  `0005_oauth_state_security.sql` (`oauth_states`: state hash, expiry,
  created, consumed, purpose), HttpOnly + Secure + SameSite=Lax cookie,
  constant-time state comparison, atomic single-use consumption, pinned
  redirect allowlist, no code/token/state in logs.
- Acceptance: the 10 tests from the design (valid / missing / invalid /
  expired / replayed / session-mismatch / concurrent / existing flow /
  no code in logs / no token leakage); suite target 122/122, `tsc`
  clean; live E2E re-verified (real Calendar event + Gmail draft,
  read-back verified); rollback plan (redeploy v29) tested.
- Gate: operator approves the deployment; never deploy without the
  live E2E re-verification or an explicit statement of the limitation.

## 2. Gmail integration reliability
- Add Gmail inbox polling (the known High gap from `docs/GAP-AUDIT.md`):
  new OAuth scope `gmail.readonly` + re-consent, poller (scheduled
  Worker trigger or an external cron hitting a gated ingest endpoint),
  dedup by message id, attachment policy unchanged (never ingested).
- Acceptance: a test email arriving in the connected inbox becomes a
  task without manual ingest; duplicates are not created; polling
  failures are logged and retried with backoff, never crash the Worker.
- Depends on: OAuth hardening (item 1) — do not widen scopes on the
  unhardened callback.

## 3. Google Calendar integration reliability
- Harden the live adapters: refresh-token rotation handling, 429 /
  5xx retry with backoff, conflict-check race (re-check immediately
  before create), dry-run fidelity (sandbox mirrors live semantics).
- Acceptance: the Phase 3 live E2E passes on demand; a forced token
  expiry mid-run recovers via refresh without operator action; a
  double-execute of the same approval creates exactly one event
  (idempotency key enforced server-side, not just client-side).

## 4. Idempotent task processing
- Server-side idempotency for agent-run and execute (keyed on task +
  plan hash), so a retried or double-clicked run cannot double-book or
  double-draft. Reconcile instead of erroring when a run is repeated.
- Acceptance: executing the same approval twice yields one calendar
  event + one draft, second run reports `already_executed` with the
  original verification records.

## 5. Email ingestion improvements
- Structured sender/subject parsing for common providers, timezone-aware
  date extraction for explicit dates (the deterministic fallback's known
  gap), better NEEDS_CLARIFICATION prompts, bulk ingest endpoint with
  per-item results.
- Acceptance: the GAP-AUDIT ingestion cases pass; no silent wrong
  dates; clarification requests name the exact missing field.

## 6. Agent workflow observability
- Per-stage timing + token usage in the execution trace; a run timeline
  view in the dashboard; structured error taxonomy for Gemini failures
  (timeout vs invalid JSON vs policy) with retry guidance.
- Acceptance: any failed run shows which stage failed, how long each
  stage took, and what to do next — without opening the Worker log.

## 7. Security event retention (implementation of the 5.4 recommendation)
- Implement `docs/SECURITY-EVENTS-RETENTION-5.4.md` items 1–2:
  `COUNT(*)` metrics queries, composite index
  `idx_sec_type_created (event_type, created_at DESC)`, cursor
  pagination (`?before_id=&limit=50`) on the events endpoint.
- Acceptance: metrics latency flat as the table grows past 10,000 rows
  (seeded test); dashboard can page past the latest 50 events.
- Policy items 3–5 (90-day hot retention, export-then-prune, 10k-row
  alert) remain operator decisions, executed manually, never by cron.

## 8. Production readiness review
- Full pre-launch pass once items 1–7 land: load test (100 concurrent
  ingests), failure-mode drill (Gemini down, Google down, D1 down),
  secret rotation procedure (ADMIN_TOKEN + Gemini key + OAuth client
  secret) tested end-to-end, runbook in `docs/RUNBOOK.md`, on-call
  contact + escalation path written down.
- Acceptance: the drill results are recorded; every failure mode has a
  named response (retry / degrade / page operator); rotation works
  without downtime.

## Explicitly out of Phase 6
- New product features (new tracks, new agent capabilities, new
  integrations beyond Gmail/Calendar reliability). The product is
  frozen at the submitted scope; Phase 6 is hardening and reliability.
- Any change to the submitted demo video, README claims, or submission
  materials after the freeze.
