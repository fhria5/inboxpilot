CREATE TABLE IF NOT EXISTS task_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transitions_task ON task_transitions(task_id);

ALTER TABLE tasks ADD COLUMN classification_json TEXT;
ALTER TABLE tasks ADD COLUMN context_json TEXT;
