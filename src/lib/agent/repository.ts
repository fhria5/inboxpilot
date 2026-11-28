// D1 repository for the Agent Core: all task/transition SQL lives here.
import type { Phase2State } from './schemas.ts';
import { nowIso } from '../db.ts';
import { canSetTaskStatus } from './stateMachine.ts';

export interface TransitionRow {
  id: number;
  task_id: string;
  from_state: string;
  to_state: string;
  reason: string | null;
  created_at: string;
}

export async function recordTransition(
  db: D1Database,
  taskId: string,
  from: Phase2State,
  to: Phase2State,
  reason = '',
): Promise<void> {
  await db
    .prepare('INSERT INTO task_transitions (task_id, from_state, to_state, reason, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(taskId, from, to, reason, nowIso())
    .run();
}

export async function listTransitions(db: D1Database, taskId: string): Promise<TransitionRow[]> {
  const res = await db
    .prepare('SELECT * FROM task_transitions WHERE task_id = ? ORDER BY id ASC')
    .bind(taskId)
    .all<TransitionRow>();
  return res.results ?? [];
}

export async function agentStateOf(db: D1Database, taskId: string): Promise<Phase2State | null> {
  const row = await db
    .prepare('SELECT to_state FROM task_transitions WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .bind(taskId)
    .first<{ to_state: string }>();
  return row ? (row.to_state as Phase2State) : null;
}

export async function saveAgentResult(
  db: D1Database,
  taskId: string,
  classification: unknown,
  extraction: unknown,
  plan: unknown,
  context: unknown,
  status: string,
): Promise<void> {
  // Phase 5.1: the persisted status must agree with the agent state.
  // An illegal transition here is a bug — refuse it loudly instead of
  // persisting a status the dashboard cannot explain.
  const current = await db.prepare('SELECT status FROM tasks WHERE id = ?').bind(taskId).first<{ status: string }>();
  if (current && !canSetTaskStatus(current.status, status)) {
    throw new Error(`illegal task status transition ${current.status} -> ${status}`);
  }
  await db
    .prepare(
      'UPDATE tasks SET classification_json = ?, extraction_json = ?, plan_json = ?, context_json = ?, status = ?, updated_at = ? WHERE id = ?',
    )
    .bind(
      JSON.stringify(classification),
      JSON.stringify(extraction),
      JSON.stringify(plan),
      JSON.stringify(context),
      status,
      nowIso(),
      taskId,
    )
    .run();
}
