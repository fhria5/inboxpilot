// Idempotency (Phase 3): stable keys derived from task identity + action
// identity. A duplicate request never repeats a potentially successful
// external side effect — it reconciles the stored record first.
// Keys are derived with a small deterministic hash (cyrb53), so they are
// stable across retries, processes, and deployments.
import { nowIso } from '../db.ts';

export function hashKey(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/** Stable idempotency key for one tool action within one task. The action
 *  identity is the canonical JSON of the tool name + validated args that
 *  identify the side effect (not volatile fields like timestamps). */
export function deriveIdempotencyKey(taskId: string, toolName: string, actionIdentity: unknown): string {
  const canonical = JSON.stringify(actionIdentity ?? null);
  return `idem_${hashKey(`${taskId}|${toolName}|${canonical}`)}`;
}

/** Identity fields per write tool — the part of the args that defines the
 *  side effect. Two calls with the same identity are the same action. */
export function actionIdentityFor(toolName: string, args: Record<string, unknown>): unknown {
  switch (toolName) {
    case 'create_calendar_event':
      return {
        title: args.title,
        start_datetime: args.start_datetime,
        end_datetime: args.end_datetime,
        timezone: args.timezone,
      };
    case 'create_email_draft':
      return { recipient: args.recipient, subject: args.subject, body: args.body };
    default:
      return args;
  }
}

export interface IdempotencyRecord {
  idempotency_key: string;
  task_id: string;
  tool_name: string;
  execution_status: string;
  result_reference: string | null;
  created_at: string;
  updated_at: string;
}

/** Atomically claim a key. Returns 'claimed' when this caller owns the
 *  execution, or the existing record when another (possibly concurrent)
 *  request already claimed it. The UNIQUE PRIMARY KEY on idempotency_key
 *  makes the claim atomic in D1. */
export async function claimIdempotency(
  db: D1Database,
  key: string,
  taskId: string,
  toolName: string,
): Promise<{ claimed: boolean; record: IdempotencyRecord | null }> {
  const now = nowIso();
  const res = await db
    .prepare(
      'INSERT INTO idempotency_records (idempotency_key, task_id, tool_name, execution_status, result_reference, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING',
    )
    .bind(key, taskId, toolName, 'in_progress', null, now, now)
    .run();
  const changes = (res as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (changes > 0) {
    return {
      claimed: true,
      record: {
        idempotency_key: key,
        task_id: taskId,
        tool_name: toolName,
        execution_status: 'in_progress',
        result_reference: null,
        created_at: now,
        updated_at: now,
      },
    };
  }
  const existing = await getIdempotency(db, key);
  return { claimed: false, record: existing };
}

export async function getIdempotency(db: D1Database, key: string): Promise<IdempotencyRecord | null> {
  return db
    .prepare('SELECT * FROM idempotency_records WHERE idempotency_key = ?')
    .bind(key)
    .first<IdempotencyRecord>();
}

export async function completeIdempotency(
  db: D1Database,
  key: string,
  status: 'succeeded' | 'failed',
  resultReference: string | null,
): Promise<void> {
  await db
    .prepare('UPDATE idempotency_records SET execution_status = ?, result_reference = ?, updated_at = ? WHERE idempotency_key = ?')
    .bind(status, resultReference, nowIso(), key)
    .run();
}
