// Reliability monitor (Phase 4): counters and metrics. No secrets are ever
// stored or returned here — counters are plain integers keyed by name.
import { nowIso } from '../db.ts';
import { redactSecrets } from './redact.ts';

export interface Metrics {
  tasks: {
    /** Count of tasks currently in status 'received' — NOT the total.
     *  The total lives in `total` below; the old code returned the total
     *  here, which mislabeled the dashboard card (G-14). */
    received: number;
    completed: number;
    failed: number;
    blocked: number;
    /** Total tasks in D1 (denominator for the task counts). */
    total: number;
    /** Full-table counts per persisted status — the dashboard chart must
     *  use these, not the 50-row task list, so the numbers always match. */
    by_status: Record<string, number>;
  };
  actions: {
    completed: number;
    failed: number;
    timeout: number;
    skipped: number;
    blocked: number;
    /** Total tool executions in D1 (denominator for the action counts).
     *  Tasks and actions are different entities: one task can run several
     *  tools, so these totals must never be compared as if they shared a
     *  denominator with the task counts. */
    total: number;
    by_status: Record<string, number>;
  };
  unverified_actions: number;
  retries: number;
  security_rejections: number;
  pending_approvals: number;
  workflow_errors: number;
  kill_switch: { account: boolean; execution: boolean };
  security_events: number;
  audit: { events: number; legacy: number };
}

export async function bumpCounter(db: D1Database, key: string, n = 1): Promise<void> {
  try {
    const row = await db.prepare('SELECT value FROM agent_health WHERE key = ?').bind(key).first<{ value: number }>();
    const now = nowIso();
    if (row) {
      await db.prepare('UPDATE agent_health SET value = ?, updated_at = ? WHERE key = ?').bind((row.value ?? 0) + n, now, key).run();
    } else {
      await db.prepare('INSERT INTO agent_health (key, value, updated_at) VALUES (?, ?, ?)').bind(key, n, now).run();
    }
  } catch {
    // Counters are best-effort: they must never break the operation that
    // tried to count.
  }
}

export async function getCounter(db: D1Database, key: string): Promise<number> {
  try {
    const row = await db.prepare('SELECT value FROM agent_health WHERE key = ?').bind(key).first<{ value: number }>();
    return row?.value ?? 0;
  } catch {
    return 0;
  }
}

export interface SecurityEventInput {
  taskId?: string | null;
  eventType: string;
  severity?: 'low' | 'medium' | 'high';
  detail?: string;
  source?: string;
}

export async function logSecurityEvent(db: D1Database, input: SecurityEventInput): Promise<void> {
  const detail = redactSecrets(String(input.detail ?? '')).slice(0, 500);
  const now = nowIso();
  try {
    await db
      .prepare('INSERT INTO security_events (task_id, event_type, severity, detail, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(input.taskId ?? null, input.eventType, input.severity ?? 'low', detail, input.source ?? 'worker', now)
      .run();
  } catch {
    // Security logging is best-effort: a logging failure must never break
    // the request path it is reporting on.
  }
}

export async function listSecurityEvents(db: D1Database, limit = 50): Promise<Array<Record<string, unknown>>> {
  const rows = (
    await db.prepare('SELECT * FROM security_events ORDER BY id DESC LIMIT ?').bind(limit).all<Record<string, unknown>>()
  ).results;
  return rows;
}

export async function collectMetrics(db: D1Database): Promise<Metrics> {
  const tasks = (await db.prepare('SELECT status FROM tasks').bind().all<{ status: string }>()).results;
  const executions = (
    await db.prepare('SELECT status FROM tool_executions').bind().all<{ status: string }>()
  ).results;
  const verifications = (
    await db.prepare('SELECT status FROM verification_results').bind().all<{ status: string }>()
  ).results;
  const pendingApprovals = (
    await db.prepare("SELECT id FROM approval_requests WHERE status = ?").bind('pending').all<{ id: string }>()
  ).results;
  const securityEvents = (await db.prepare('SELECT id FROM security_events').bind().all<{ id: number }>()).results;
  const auditRows = (await db.prepare('SELECT seq FROM audit_log').bind().all<{ seq: number | null }>()).results;
  const kill = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('kill_switch')
    .first<{ value: string }>();
  const count = (rows: Array<{ status: string }>, s: string) => rows.filter((r) => r.status === s).length;
  const byStatus = (rows: Array<{ status: string }>): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = (out[r.status] ?? 0) + 1;
    return out;
  };
  return {
    tasks: {
      received: count(tasks, 'received'),
      completed: count(tasks, 'verified') + count(tasks, 'executed'),
      failed: count(tasks, 'failed'),
      blocked: count(tasks, 'blocked'),
      total: tasks.length,
      by_status: byStatus(tasks),
    },
    actions: {
      completed: count(executions, 'ok'),
      failed: count(executions, 'error'),
      timeout: count(executions, 'timeout'),
      skipped: count(executions, 'skipped'),
      blocked: count(executions, 'blocked'),
      total: executions.length,
      by_status: byStatus(executions),
    },
    unverified_actions: verifications.filter((v) => v.status === 'UNVERIFIED').length,
    retries: await getCounter(db, 'retries'),
    security_rejections: await getCounter(db, 'security_rejections'),
    pending_approvals: pendingApprovals.length,
    workflow_errors: await getCounter(db, 'workflow_errors'),
    kill_switch: {
      account: (await db.prepare('SELECT enabled FROM kill_switch_state WHERE scope = ?').bind('account').first<{ enabled: number }>())?.enabled === 1,
      execution: kill?.value === '1',
    },
    security_events: securityEvents.length,
    audit: {
      events: auditRows.length,
      legacy: auditRows.filter((r) => r.seq === null || r.seq === undefined).length,
    },
  };
}
