// D1 helpers: tasks + audit log.
import type { TaskRow } from '../types';
import { computeEventHash } from './security/audit-chain.ts';
import { redactSecrets } from './security/redact.ts';
import { effectiveStatusOf } from './agent/stateMachine.ts';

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

// Audit trail (Phase 1 + Phase 4 chain). Detail is redacted (no secrets) and
// truncated before storage. Each row extends the tamper-evident chain:
// seq + SHA-256 over a canonical serialization of the event plus the
// previous row's hash ('GENESIS' for the first chained row). A single
// retry guards the seq read-then-insert against a concurrent writer.
// New columns are appended after (task_id, action, detail, created_at) so
// test fakes that destructure the first four bind params keep working.
export async function audit(
  db: D1Database,
  taskId: string | null,
  action: string,
  detail = '',
  opts: { actor?: string; eventType?: string; decision?: string; result?: string } = {},
): Promise<void> {
  const clean = redactSecrets(String(detail ?? '')).slice(0, 500);
  const timestamp = nowIso();
  const actor = opts.actor ?? 'system';
  const eventType = opts.eventType ?? 'task';
  const decision = opts.decision ?? '';
  const result = opts.result ?? '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const last = await db
      .prepare('SELECT seq, event_hash FROM audit_log ORDER BY seq DESC LIMIT 1')
      .bind()
      .first<{ seq: number | null; event_hash: string | null }>();
    const seq = (last?.seq ?? 0) + 1;
    const previous_hash = last?.event_hash ?? 'GENESIS';
    const event_hash = await computeEventHash({
      seq,
      timestamp,
      actor,
      task_id: taskId,
      event_type: eventType,
      action,
      decision,
      result,
      detail: clean,
      previous_hash,
    });
    try {
      await db
        .prepare(
          'INSERT INTO audit_log (task_id, action, detail, created_at, seq, actor, event_type, decision, result, previous_hash, event_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(taskId, action, clean, timestamp, seq, actor, eventType, decision, result, previous_hash, event_hash)
        .run();
      return;
    } catch (e) {
      if (attempt === 1) throw e;
    }
  }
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
    // Derived display status (Phase 5.1): 'planned' + write tools and no
    // approval reads as 'needs_approval'; 'awaiting_approval' reads as
    // 'approved' (the stored name is backwards — approval already
    // happened). The persisted `status` stays the source of truth.
    effective_status: effectiveStatusOf(row),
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
