// Recovery engine (Phase 4): safe recovery on workflow restart.
// - Retrieves task state, previous execution records, and idempotency records.
// - Reconciles uncertain external actions by reading the external resource
//   back (calendar event / gmail draft) through the adapters — never by
//   re-executing the write.
// - A write that landed is marked succeeded; one that did not land is marked
//   failed and UNVERIFIED. A non-idempotent operation is never repeated
//   blindly. Recovery records are persisted and exposed via the API.
import { nowIso, getTask } from '../db.ts';
import type { TaskRow } from '../../types';
import { completeIdempotency } from '../exec/idempotency.ts';
import { listToolExecutions, listVerifications, recordVerification } from '../exec/repository.ts';
import type { VerificationStatus } from '../exec/verifier.ts';
import { buildLiveAdapters, buildSandboxAdapters, type Adapters } from '../exec/adapters.ts';
import type { ExecutionMode } from '../exec/adapters.ts';

export interface UncertainItem {
  idempotency_key: string;
  tool_name: string;
  resource_type: string;
  status: string;
  result_reference: string | null;
}

export interface RecoveryAnalysis {
  task_id: string;
  task_status: string;
  executions: number;
  verifications: number;
  uncertain: UncertainItem[];
  reconciled: string[];
  unresolved: string[];
  safe_to_resume: boolean;
  notes: string[];
}

export async function analyzeRecovery(db: D1Database, taskId: string): Promise<RecoveryAnalysis | null> {
  const task: TaskRow | null = await getTask(db, taskId);
  if (!task) return null;
  const executions = await listToolExecutions(db, taskId);
  const verifications = await listVerifications(db, taskId);
  const idemRows = (
    await db.prepare('SELECT * FROM idempotency_records WHERE task_id = ?').bind(taskId).all<{
      idempotency_key: string;
      tool_name: string;
      execution_status: string;
      result_reference: string | null;
    }>()
  ).results;
  const uncertain: UncertainItem[] = [];
  for (const row of idemRows) {
    if (row.execution_status === 'in_progress') {
      uncertain.push({
        idempotency_key: row.idempotency_key,
        tool_name: row.tool_name,
        resource_type: row.tool_name,
        status: 'in_progress',
        result_reference: row.result_reference,
      });
    }
  }
  for (const ex of executions) {
    if ((ex.status === 'error' || ex.status === 'timeout') && ex.idempotency_key) {
      const verified = verifications.some(
        (v) => v.tool_name === ex.tool_name && v.status === 'VERIFIED',
      );
      if (!verified && !uncertain.some((u) => u.idempotency_key === ex.idempotency_key)) {
        uncertain.push({
          idempotency_key: ex.idempotency_key,
          tool_name: ex.tool_name,
          resource_type: ex.tool_name,
          status: ex.status,
          result_reference: ex.result_reference,
        });
      }
    }
  }
  const notes: string[] = [];
  if (uncertain.length === 0) notes.push('no uncertain actions found');
  return {
    task_id: taskId,
    task_status: task.status,
    executions: executions.length,
    verifications: verifications.length,
    uncertain,
    reconciled: [],
    unresolved: [],
    safe_to_resume: uncertain.length === 0,
    notes,
  };
}

async function readBack(adapters: Adapters, item: UncertainItem): Promise<{ found: boolean; detail: string }> {
  try {
    // Tool names are stored both ways: resolved registry names
    // ('create_calendar_event') in idempotency records and dotted Phase 1
    // names ('calendar.create_event') in legacy plans — accept either.
    const isCalendar = item.tool_name === 'create_calendar_event' || item.tool_name === 'calendar.create_event';
    const isDraft = item.tool_name === 'create_email_draft' || item.tool_name === 'gmail.create_draft';
    if (isCalendar && item.result_reference) {
      const ev = await adapters.calendar.getEvent(item.result_reference);
      return { found: !!ev, detail: ev ? `event ${item.result_reference} exists` : `event ${item.result_reference} not found` };
    }
    if (isDraft && item.result_reference) {
      const draft = await adapters.gmail.getDraft(item.result_reference);
      return { found: !!draft, detail: draft ? `draft ${item.result_reference} exists` : `draft ${item.result_reference} not found` };
    }
    return { found: false, detail: 'no read-back available for this tool' };
  } catch (e) {
    return { found: false, detail: `read-back failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export interface RecoveryRunResult extends RecoveryAnalysis {
  recovery_record_id: number | null;
}

/** Reconcile uncertain writes and persist the recovery record. Does NOT
 *  re-execute any write. Does NOT change the task status — a human decides
 *  the next step after seeing the report. */
export async function runRecovery(
  db: D1Database,
  taskId: string,
  mode: ExecutionMode,
  env: { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string },
  adapters?: Adapters,
): Promise<RecoveryRunResult | null> {
  const analysis = await analyzeRecovery(db, taskId);
  if (!analysis) return null;
  const used = adapters ?? (mode === 'live' ? await buildLiveAdapters(env, db) : buildSandboxAdapters(db));
  const reconciled: string[] = [];
  const unresolved: string[] = [];
  for (const item of analysis.uncertain) {
    const rb = await readBack(used, item);
    if (rb.found) {
      await completeIdempotency(db, item.idempotency_key, 'succeeded', item.result_reference ?? '');
      reconciled.push(`${item.idempotency_key} (${rb.detail})`);
    } else {
      await completeIdempotency(db, item.idempotency_key, 'failed', null);
      const execs = (await listToolExecutions(db, taskId)).filter((e) => e.idempotency_key === item.idempotency_key);
      const toolExecutionId = execs.length > 0 ? execs[0].id : 0;
      if (toolExecutionId > 0) {
        const status: VerificationStatus = 'UNVERIFIED';
        await recordVerification(db, {
          task_id: taskId,
          tool_name: item.tool_name,
          resource_type: item.tool_name,
          resource_id: item.result_reference,
          status,
          expected_json: JSON.stringify({ reconciled: false }),
          actual_json: JSON.stringify({ reconciled: false, detail: rb.detail }),
        });
      }
      unresolved.push(`${item.idempotency_key} (${rb.detail})`);
    }
  }
  const safe = unresolved.length === 0;
  const now = nowIso();
  const data = JSON.stringify({ ...analysis, reconciled, unresolved, safe_to_resume: safe });
  const inserted = await db
    .prepare('INSERT INTO recovery_records (task_id, type, status, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(taskId, 'recovery_run', safe ? 'resolved' : 'partial', data, now, now)
    .run();
  const recordId = (inserted.meta as { last_row_id?: number } | undefined)?.last_row_id ?? null;
  return {
    ...analysis,
    reconciled,
    unresolved,
    safe_to_resume: safe,
    recovery_record_id: recordId,
    notes: safe ? ['all uncertain actions reconciled'] : ['unresolved actions marked UNVERIFIED; do not retry blindly'],
  };
}
