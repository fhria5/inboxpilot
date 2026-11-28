// D1 helpers: tasks + audit log.
import type { TaskRow } from '../types';

export function nowIso(): string {
  return new Date().toISOString();
}

export function newTaskId(): string {
  return `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function getTask(db: D1Database, id: string): Promise<TaskRow | null> {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<TaskRow>();
}

export async function getTaskByKey(db: D1Database, key: string): Promise<TaskRow | null> {
  return db
    .prepare('SELECT * FROM tasks WHERE idempotency_key = ?')
    .bind(key)
    .first<TaskRow>();
}

export async function listTasks(db: D1Database, limit = 50): Promise<TaskRow[]> {
  const res = await db
    .prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?')
    .bind(limit)
    .all<TaskRow>();
  return res.results ?? [];
}

export async function insertTask(
  db: D1Database,
  task: Pick<TaskRow, 'id' | 'idempotency_key' | 'subject' | 'sender' | 'body' | 'status'>,
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      'INSERT INTO tasks (id, idempotency_key, subject, sender, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(task.id, task.idempotency_key, task.subject, task.sender, task.body, task.status, now, now)
    .run();
}

export async function updateTask(
  db: D1Database,
  id: string,
  patch: Partial<Pick<TaskRow, 'status' | 'extraction_json' | 'plan_json' | 'classification_json' | 'context_json'>>,
): Promise<void> {
  const sets: string[] = ['updated_at = ?'];
  const values: unknown[] = [nowIso()];
  for (const [k, v] of Object.entries(patch)) {
    sets.push(`${k} = ?`);
    values.push(v ?? null);
  }
  values.push(id);
  await db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
}

export async function audit(db: D1Database, taskId: string | null, action: string, detail = ''): Promise<void> {
  await db
    .prepare('INSERT INTO audit_log (task_id, action, detail, created_at) VALUES (?, ?, ?, ?)')
    .bind(taskId, action, detail, nowIso())
    .run();
}

export async function listAudit(db: D1Database, limit = 100): Promise<unknown[]> {
  const res = await db
    .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
    .bind(limit)
    .all();
  return res.results ?? [];
}

export function publicTask(row: TaskRow): Record<string, unknown> {
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    subject: row.subject,
    from: row.sender,
    status: row.status,
    extraction: row.extraction_json ? safeJson(row.extraction_json) : null,
    plan: row.plan_json ? safeJson(row.plan_json) : null,
    classification: row.classification_json ? safeJson(row.classification_json) : null,
    context: row.context_json ? safeJson(row.context_json) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
