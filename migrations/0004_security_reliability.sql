-- Phase 4: Security & Reliability Engine.
-- Approval requests (payload-bound, expiring, one-time), security events,
-- kill-switch state (account + execution scopes), recovery records, and
-- agent-health counters. The audit chain extends the existing audit_log
-- table (hash/sequence columns) instead of duplicating it; rows written
-- before this migration have NULL seq and are reported as legacy by the
-- chain verifier.
CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  action TEXT NOT NULL,
  tool_names_json TEXT,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by TEXT,
  approved_by TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appr_task ON approval_requests(task_id);
CREATE INDEX IF NOT EXISTS idx_appr_status ON approval_requests(status);

CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'low',
  detail TEXT,
  source TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sec_task ON security_events(task_id);
CREATE INDEX IF NOT EXISTS idx_sec_type ON security_events(event_type);
CREATE INDEX IF NOT EXISTS idx_sec_severity ON security_events(severity);

CREATE TABLE IF NOT EXISTS kill_switch_state (
  scope TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  actor TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  data_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_task ON recovery_records(task_id);
CREATE INDEX IF NOT EXISTS idx_rec_type ON recovery_records(type);
CREATE INDEX IF NOT EXISTS idx_rec_status ON recovery_records(status);

CREATE TABLE IF NOT EXISTS agent_health (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Audit chain columns on the existing audit_log table. Legacy rows keep
-- NULL seq/event_hash and are counted (not verified) by the chain verifier.
ALTER TABLE audit_log ADD COLUMN seq INTEGER;
ALTER TABLE audit_log ADD COLUMN actor TEXT;
ALTER TABLE audit_log ADD COLUMN event_type TEXT;
ALTER TABLE audit_log ADD COLUMN decision TEXT;
ALTER TABLE audit_log ADD COLUMN result TEXT;
ALTER TABLE audit_log ADD COLUMN previous_hash TEXT;
ALTER TABLE audit_log ADD COLUMN event_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_seq ON audit_log(seq);
CREATE INDEX IF NOT EXISTS idx_audit_event_hash ON audit_log(event_hash);
