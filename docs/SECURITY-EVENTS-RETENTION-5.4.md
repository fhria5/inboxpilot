# InboxPilot — Security Events Retention Recommendation (Phase 5.4, Part E)

Status: **RECOMMENDATION ONLY — no rows deleted, no code changed, no
migration written.** Phase 5.3 fixed the auth-failure logging flood
(D1-gated sampling); this document answers what happens to the tables
over time. Any prune needs an operator-approved policy + a pre-prune
export first.

## Current state (measured 29 Nov 2026, 11:48 WITA)

- `security_events`: **72 rows total**. The latest 50 are all
  `auth_failure` — dominated by Muse's own smoke-test / burst probes
  from Phase 5.3 (11:09–11:43 WITA), not by real attacks. No foreign
  activity observed.
- `audit_log`: **172 events + 52 legacy rows**.
- Indexes (`migrations/0004_security_reliability.sql`): `security_events`
  has `idx_sec_task (task_id)`, `idx_sec_type (event_type)`,
  `idx_sec_severity (severity)` — **no index on `created_at`**.
- Reads: `listSecurityEvents` is correctly capped at 50 rows.
  `collectMetrics` (`src/lib/security/monitor.ts`) runs
  `SELECT id FROM security_events` with **no LIMIT** and loads every row
  id into memory on every `GET /api/metrics` (every authenticated
  dashboard refresh) — the only unbounded read in the metrics path.
- Writes: since Phase 5.3 (durable B2), at most 1 row per action per
  10 minutes → ~2 rows/10 min across all 23 gated endpoints,
  **~330 rows/day worst case** under a sustained flood; ~0–2/day in
  normal operation.

## Growth model

| Scenario | Rows/day | Time to 10,000 rows | Time to 5 GB (at ~200 B/row) |
|---|---|---|---|
| Normal operation | ~0–2 | ~14 years | never (practical) |
| Sustained flood (B2 bound) | ~330 | ~30 days | ~40+ years |
| Pre-5.3 (unbounded, for comparison) | up to 100,000 | < 1 day | ~200 days |

Storage is not the risk. The binding constraints are (1) the metrics
full-scan cost, which grows linearly with table size, and (2) the
dashboard events view becoming noise-dominated during a flood.

## Recommendations (in priority order)

1. **Bound the metrics queries (Phase 6, code).** Replace the
   `SELECT id FROM security_events` full-scan in `collectMetrics` with
   `SELECT COUNT(*) FROM security_events` (and the same for the other
   `SELECT id/status/seq` scans where only a count is used). Same
   numbers, no row materialization. Add a composite index
   `idx_sec_type_created (event_type, created_at DESC)` via migration —
   it serves both the B2 gate query (`WHERE event_type = ? ORDER BY
   created_at DESC LIMIT 50`) and any future time-range reads.
2. **Cursor pagination for the events view (Phase 6, code).** The
   dashboard currently shows the latest 50 rows with no way to page
   further. Add `?before_id=<id>&limit=50` (keyset on the
   auto-increment `id`) to `listSecurityEvents` / `GET
   /api/security/events`. No offset pagination (it degrades with table
   size).
3. **Retention windows (policy, operator approval required).**
   - `security_events`: **90 days hot.** Rows older than 90 days are
     exported (JSON via the existing API, verified by row count) and
     then pruned, only with explicit operator approval per prune run.
     Rationale: 90 days covers the hackathon judging window and any
     incident review; older auth-failure rows have no forensic value
     beyond a count.
   - `audit_log`: **indefinite — never prune to save space.** The audit
     chain is hash-linked (`GET /api/audit/verify`); deleting rows
     breaks verification. If it ever grows large, archive by exporting
     the full chain + verifying it first, and only then consider
     moving — never silently deleting — old segments. At ~172 rows,
     this is not a near-term concern.
   - `task_transitions`, `tool_executions`, `verification_results`:
     keep with their tasks; prune only together with a task archive, if
     one is ever designed. Out of scope for this recommendation.
4. **Archive strategy.** Before any prune: export the affected rows as
   JSON (one file per table per prune run, stored in the repo under
   `docs/archive/` or in the operator's Drive — operator picks the
   store), record the export's SHA-256 + row count in the prune log,
   then delete by `id` range. The prune itself is a manual, operator-
   approved operation — never a cron, never automatic.
5. **Monitoring (no code needed to start).** Watch the metrics count:
   alert the operator (proactive message) if `security_events` exceeds
   **10,000 rows** — at the B2 bound that means ~30 days of sustained
   flooding, i.e. something worth a human look, not a routine prune.

## What this document does NOT authorize

- No automatic deletion of any event, ever, without a per-run operator
  approval.
- No deletion of `audit_log` rows to reduce database size.
- No change to the B2 sampling rule (first failure per action per
  10 minutes) — retention is a separate concern from sampling.
- No implementation in Phase 5.4. Items 1–2 belong to Phase 6 (code);
  items 3–5 are policy decisions for the operator.

## Remaining risks

- The metrics full-scan is the only unbounded read left; at 72 rows it
  is trivial, but a 30-day flood (~10,000 rows) would make every
  dashboard refresh measurably heavier until item 1 lands.
- Without a retention policy, a sustained flood still grows the table
  ~330 rows/day indefinitely — bounded, but not self-cleaning.
- The latest-50 events view is already noise-dominated by test traffic;
  real operator mistakes are hard to spot in it. Cursor pagination
  (item 2) plus a severity/type filter in the dashboard would fix that.
