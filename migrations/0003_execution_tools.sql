-- Phase 3: Tool Execution Engine.
-- Tool executions, idempotency records, verification results, execution
-- errors, external resource references, and the sandbox stores. Sandbox
-- tables are namespaced away from any live Google data by design: live
-- adapters never read or write them.
CREATE TABLE IF NOT EXISTS tool_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  step_index INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  input_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  verification TEXT,
  result_reference TEXT,
  error TEXT,
  duration_ms INTEGER,
  mode TEXT NOT NULL DEFAULT 'sandbox',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_exec_task ON tool_executions(task_id);
CREATE INDEX IF NOT EXISTS idx_tool_exec_key ON tool_executions(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_tool_exec_status ON tool_executions(status);

CREATE TABLE IF NOT EXISTS idempotency_records (
  idempotency_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  execution_status TEXT NOT NULL DEFAULT 'in_progress',
  result_reference TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idem_task ON idempotency_records(task_id);
CREATE INDEX IF NOT EXISTS idx_idem_status ON idempotency_records(execution_status);

CREATE TABLE IF NOT EXISTS verification_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  status TEXT NOT NULL,
  expected_json TEXT,
  actual_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verif_task ON verification_results(task_id);
CREATE INDEX IF NOT EXISTS idx_verif_status ON verification_results(status);

CREATE TABLE IF NOT EXISTS execution_errors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  error_code TEXT NOT NULL,
  message TEXT,
  retryable INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exec_err_task ON execution_errors(task_id);

CREATE TABLE IF NOT EXISTS sandbox_calendar_events (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  start_datetime TEXT NOT NULL,
  end_datetime TEXT NOT NULL,
  timezone TEXT NOT NULL,
  attendees_json TEXT,
  external_event_id TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_ev_task ON sandbox_calendar_events(task_id);
CREATE INDEX IF NOT EXISTS idx_sandbox_ev_key ON sandbox_calendar_events(idempotency_key);

CREATE TABLE IF NOT EXISTS sandbox_email_drafts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  source_email_id TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sandbox_draft_task ON sandbox_email_drafts(task_id);
CREATE INDEX IF NOT EXISTS idx_sandbox_draft_key ON sandbox_email_drafts(idempotency_key);

CREATE TABLE IF NOT EXISTS sandbox_emails (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  body TEXT NOT NULL,
  received_at TEXT NOT NULL
);

-- Deterministic sample data for the sandbox (clearly namespaced, never
-- mixed with live Google accounts).
INSERT OR IGNORE INTO sandbox_emails (id, subject, sender, body, received_at) VALUES
  ('sample-email-1', 'Meeting: Design review', 'lia@example.com', 'Hi, can we meet tomorrow 10:00-11:00 to review the new design?', '2026-11-28T02:00:00.000Z'),
  ('sample-email-2', 'Report deadline Friday', 'boss@example.com', 'Please submit the final report by Friday 5pm.', '2026-11-28T02:00:00.000Z');
INSERT OR IGNORE INTO sandbox_calendar_events (id, task_id, title, description, start_datetime, end_datetime, timezone, attendees_json, external_event_id, idempotency_key, created_at, updated_at) VALUES
  ('sample-event-1', NULL, 'Team standup', 'Daily standup', '2026-11-29T09:00:00', '2026-11-29T09:30:00', 'Asia/Makassar', '[]', NULL, 'seed-sample-event-1', '2026-11-28T02:00:00.000Z', '2026-11-28T02:00:00.000Z'),
  ('sample-event-2', NULL, 'Lunch with client', 'Quarterly catch-up', '2026-11-29T12:00:00', '2026-11-29T13:00:00', 'Asia/Makassar', '[]', NULL, 'seed-sample-event-2', '2026-11-28T02:00:00.000Z', '2026-11-28T02:00:00.000Z');
