// D1 repository for the execution engine: tool executions, verification
// results, and execution errors. All Phase 3 writes go through here so
// every side effect leaves a persistent, queryable trace.
import { nowIso } from '../db.ts';

export interface ToolExecutionRow {
  id: number;
  task_id: string;
  tool_name: string;
  step_index: number;
  idempotency_key: string | null;
  input_json: string | null;
  status: string;
  verification: string | null;
  result_reference: string | null;
  error: string | null;
  duration_ms: number | null;
  mode: string;
  created_at: string;
  updated_at: string;
}

export interface VerificationRow {
  id: number;
  task_id: string;
  tool_name: string;
  resource_type: string;
  resource_id: string | null;
  status: string;
  expected_json: string | null;
  actual_json: string | null;
  created_at: string;
}

export interface ExecutionErrorRow {
  id: number;
  task_id: string;
  tool_name: string;
  error_code: string;
  message: string | null;
  retryable: number;
  created_at: string;
}

export async function recordToolExecution(
  db: D1Database,
  row: {
    task_id: string;
    tool_name: string;
    step_index: number;
    idempotency_key?: string | null;
    input_json?: string | null;
    status: string;
    verification?: string | null;
    result_reference?: string | null;
    error?: string | null;
    duration_ms?: number | null;
    mode: string;
  },
): Promise<number> {
  const now = nowIso();
  const res = await db
    .prepare(
      'INSERT INTO tool_executions (task_id, tool_name, step_index, idempotency_key, input_json, status, verification, result_reference, error, duration_ms, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      row.task_id, row.tool_name, row.step_index, row.idempotency_key ?? null,
      row.input_json ?? null, row.status, row.verification ?? null,
      row.result_reference ?? null, row.error ?? null, row.duration_ms ?? null,
      row.mode, now, now,
    )
    .run();
  return (res as unknown as { meta?: { last_row_id?: number } }).meta?.last_row_id ?? 0;
}

export async function listToolExecutions(db: D1Database, taskId: string): Promise<ToolExecutionRow[]> {
  const res = await db
    .prepare('SELECT * FROM tool_executions WHERE task_id = ? ORDER BY step_index ASC, id ASC')
    .bind(taskId)
    .all<ToolExecutionRow>();
  return res.results ?? [];
}

export async function recordVerification(
  db: D1Database,
  row: {
    task_id: string;
    tool_name: string;
    resource_type: string;
    resource_id?: string | null;
    status: string;
    expected_json?: string | null;
    actual_json?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO verification_results (task_id, tool_name, resource_type, resource_id, status, expected_json, actual_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      row.task_id, row.tool_name, row.resource_type, row.resource_id ?? null,
      row.status, row.expected_json ?? null, row.actual_json ?? null, nowIso(),
    )
    .run();
}

export async function listVerifications(db: D1Database, taskId: string): Promise<VerificationRow[]> {
  const res = await db
    .prepare('SELECT * FROM verification_results WHERE task_id = ? ORDER BY id ASC')
    .bind(taskId)
    .all<VerificationRow>();
  return res.results ?? [];
}

export async function recordExecutionError(
  db: D1Database,
  row: { task_id: string; tool_name: string; error_code: string; message?: string | null; retryable?: boolean },
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO execution_errors (task_id, tool_name, error_code, message, retryable, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(row.task_id, row.tool_name, row.error_code, row.message ?? null, row.retryable ? 1 : 0, nowIso())
    .run();
}

export async function listExecutionErrors(db: D1Database, taskId: string): Promise<ExecutionErrorRow[]> {
  const res = await db
    .prepare('SELECT * FROM execution_errors WHERE task_id = ? ORDER BY id ASC')
    .bind(taskId)
    .all<ExecutionErrorRow>();
  return res.results ?? [];
}
