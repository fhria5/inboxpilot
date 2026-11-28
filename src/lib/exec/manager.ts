// Execution manager (Phase 3 + Phase 4 policy/retry layer): the only path
// from an approved plan to a side effect. The planner never executes
// anything; every step here is registry-checked, argument-validated,
// policy-checked, idempotency-claimed, executed in order, recorded, and
// independently verified. Unknown tools, invalid args, policy denials, and
// unapproved writes are refused. Retries are classified (only transient
// failures), bounded (max 3 attempts), and back off with jitter under an
// overall execution deadline.
import { audit, updateTask } from '../db.ts';
import { killSwitchOn } from '../safety.ts';
import { canSetTaskStatus } from '../agent/stateMachine.ts';
import { evaluatePolicy } from '../security/policy.ts';
import { classifyRetry, backoffDelayMs, MAX_ATTEMPTS_DEFAULT, MAX_OVERALL_MS_DEFAULT, BACKOFF_BASE_MS } from '../security/retry.ts';
import { isExecutionBlocked } from '../security/killswitch.ts';
import { verifyTaskApproval, markApprovalUsed } from '../security/approval.ts';
import { bumpCounter, logSecurityEvent } from '../security/monitor.ts';
import type { Env, Plan, TaskRow } from '../../types.ts';
import type { StructuredPlan } from '../agent/schemas.ts';
import {
  getToolDefinition,
  resolveToolName,
  validateToolArgs,
} from './registry.ts';
import {
  buildLiveAdapters,
  buildSandboxAdapters,
  getExecutionMode,
  ToolError,
  type Adapters,
  type ExecutionMode,
} from './adapters.ts';
import {
  actionIdentityFor,
  claimIdempotency,
  completeIdempotency,
  deriveIdempotencyKey,
  getIdempotency,
  type IdempotencyRecord,
} from './idempotency.ts';
import {
  listExecutionErrors,
  listToolExecutions,
  recordExecutionError,
  recordToolExecution,
} from './repository.ts';
import {
  verifyCalendarEvent,
  verifyEmailDraft,
  type VerificationStatus,
} from './verifier.ts';

export type StepStatus =
  | 'ok'
  | 'blocked'
  | 'error'
  | 'timeout'
  | 'dry_run'
  | 'skipped'
  | 'duplicate'
  | 'duplicate_in_progress';

export interface ManagerStep {
  step_index: number;
  tool: string;
  resolved_tool: string | null;
  status: StepStatus;
  verification: VerificationStatus | 'not_applicable' | 'not_verified';
  result_reference: string | null;
  error: string | null;
  duration_ms: number;
}

export interface ExecutionReport {
  task_id: string;
  mode: ExecutionMode;
  overall: 'completed' | 'partial' | 'failed' | 'dry_run';
  verified: boolean;
  dry_run: boolean;
  steps: ManagerStep[];
}

export interface ManagerOptions {
  adapters?: Adapters;
  /** Test override: per-tool timeout in ms (defaults to the registry value). */
  timeoutMs?: number;
  /** Test override: max attempts per step (default 3 = initial + 2 retries). */
  maxAttempts?: number;
  /** Approval context for policy evaluation. When absent, direct internal
   *  calls are treated as trusted (the HTTP route always supplies the real
   *  approval state); this layering is a known limitation, documented in
   *  the README. */
  approval?: { valid: boolean };
  /** Test override: overall execution deadline in ms (default 25_000). */
  maxOverallMs?: number;
  /** Test override: backoff base in ms (default 100). */
  backoffBaseMs?: number;
}

export interface MaterializeInput {
  subject: string;
  sender: string;
  timezone: string;
}

function addMinutes(start: string, minutes: number): string {
  // Treat the wall-clock input as UTC throughout: parsing it as local time
  // and formatting with getUTC* shifted the result by the runtime offset
  // (e.g. 10:00 WITA became 03:00 UTC), so end landed before start.
  const [datePart, timePart] = start.split('T');
  const [y, m, day] = datePart.split('-').map(Number);
  const [hh, mm, ss = 0] = timePart.split(':').map(Number);
  const out = new Date(Date.UTC(y, m - 1, day, hh, mm, ss) + minutes * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${out.getUTCFullYear()}-${p(out.getUTCMonth() + 1)}-${p(out.getUTCDate())}T${p(out.getUTCHours())}:${p(out.getUTCMinutes())}`;
}

function isEmailLike(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

function draftBody(summary: string, date: string | null, time: string | null, duration: number | null, timezone: string): string {
  const lines = ['Hi,', '', `Following up on your email: ${summary}`];
  if (date && time) {
    lines.push(`Proposed time: ${date} at ${time} (${timezone})${duration ? `, ${duration} minutes` : ''}.`);
  } else if (date) {
    lines.push(`Proposed date: ${date} (${timezone}).`);
  }
  lines.push('', 'This draft was prepared by InboxPilot from your email. Please review before sending.');
  return lines.join('\n');
}

/** Turn a Phase 2 structured plan (required_tools only) into concrete,
 *  registry-validated tool calls using the extraction + task facts. */
export function materializeStructuredPlan(
  plan: StructuredPlan,
  extraction: { date: string | null; time: string | null; duration_minutes: number | null; summary: string },
  input: MaterializeInput,
): Array<{ tool: string; args: Record<string, unknown> }> {
  const actions: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const duration = extraction.duration_minutes ?? 60;
  if (plan.required_tools.includes('calendar.check_conflict') && extraction.date && extraction.time) {
    const start = `${extraction.date}T${extraction.time}`;
    actions.push({
      tool: 'detect_conflicts',
      args: { start_datetime: start, end_datetime: addMinutes(start, duration), timezone: input.timezone },
    });
  }
  if (plan.required_tools.includes('calendar.create_event') && extraction.date && extraction.time) {
    const start = `${extraction.date}T${extraction.time}`;
    const attendees = isEmailLike(input.sender) ? [input.sender] : [];
    actions.push({
      tool: 'create_calendar_event',
      args: {
        title: extraction.summary || input.subject,
        description: extraction.summary,
        start_datetime: start,
        end_datetime: addMinutes(start, duration),
        timezone: input.timezone,
        attendees,
      },
    });
  }
  if (plan.required_tools.includes('gmail.create_draft')) {
    actions.push({
      tool: 'create_email_draft',
      args: {
        recipient: input.sender,
        subject: `Re: ${input.subject}`,
        body: draftBody(extraction.summary || input.subject, extraction.date, extraction.time, extraction.duration_minutes, input.timezone),
      },
    });
  }
  return actions;
}

/** Normalize a Phase 1 plan (legacy dotted tool names + loose args) into
 *  registry tool calls. */
export function normalizeLegacyPlan(
  plan: Plan,
  task: { subject: string; sender: string },
  timezone: string,
): Array<{ tool: string; args: Record<string, unknown> }> {
  const actions: Array<{ tool: string; args: Record<string, unknown> }> = [];
  for (const action of plan.actions) {
    const a = action.args as Record<string, unknown>;
    if (action.tool === 'calendar.check_conflict' && typeof a.date === 'string' && typeof a.time === 'string') {
      const start = `${a.date}T${a.time}`;
      const duration = typeof a.duration_minutes === 'number' ? a.duration_minutes : 60;
      actions.push({
        tool: 'detect_conflicts',
        args: { start_datetime: start, end_datetime: addMinutes(start, duration), timezone },
      });
    } else if (action.tool === 'calendar.create_event' && typeof a.date === 'string' && typeof a.time === 'string') {
      const start = `${a.date}T${a.time}`;
      const duration = typeof a.duration_minutes === 'number' ? a.duration_minutes : 60;
      actions.push({
        tool: 'create_calendar_event',
        args: {
          title: typeof a.summary === 'string' && a.summary ? a.summary : task.subject,
          description: typeof a.summary === 'string' ? a.summary : '',
          start_datetime: start,
          end_datetime: addMinutes(start, duration),
          timezone,
          attendees: isEmailLike(task.sender) ? [task.sender] : [],
        },
      });
    } else if (action.tool === 'gmail.create_draft') {
      const summary = typeof a.summary === 'string' ? a.summary : task.subject;
      actions.push({
        tool: 'create_email_draft',
        args: {
          recipient: task.sender,
          subject: `Re: ${task.subject}`,
          body: draftBody(summary, null, null, null, timezone),
        },
      });
    } else {
      // Unknown legacy tool: keep the name so the registry rejects it loudly.
      actions.push({ tool: action.tool, args: a });
    }
  }
  return actions;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new ToolError('timeout', `Tool timed out after ${ms}ms.`, true)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface StepContext {
  db: D1Database;
  taskId: string;
  mode: ExecutionMode;
  adapters: Adapters;
  timeoutMs?: number;
  maxAttempts: number;
  approvalValid: boolean;
  backoffBaseMs: number;
}

async function reconcileAfterTimeout(
  ctx: StepContext,
  toolName: string,
  key: string,
): Promise<{ found: boolean; resourceId: string | null }> {
  // Sandbox: the store can be queried by idempotency key, so a write that
  // landed while its response was lost is found without re-executing.
  if (ctx.mode !== 'sandbox') return { found: false, resourceId: null };
  if (toolName === 'create_calendar_event') {
    const row = await ctx.db
      .prepare('SELECT id FROM sandbox_calendar_events WHERE idempotency_key = ?')
      .bind(key)
      .first<{ id: string }>();
    return row ? { found: true, resourceId: row.id } : { found: false, resourceId: null };
  }
  if (toolName === 'create_email_draft') {
    const row = await ctx.db
      .prepare('SELECT id FROM sandbox_email_drafts WHERE idempotency_key = ?')
      .bind(key)
      .first<{ id: string }>();
    return row ? { found: true, resourceId: row.id } : { found: false, resourceId: null };
  }
  return { found: false, resourceId: null };
}

async function waitForClaim(
  db: D1Database,
  key: string,
  timeoutMs = 2000,
): Promise<IdempotencyRecord | null> {
  const deadline = Date.now() + timeoutMs;
  let record = await getIdempotency(db, key);
  while (record && record.execution_status === 'in_progress' && Date.now() < deadline) {
    await sleep(100);
    record = await getIdempotency(db, key);
  }
  return record;
}

async function runOneStep(
  ctx: StepContext,
  stepIndex: number,
  rawTool: string,
  rawArgs: Record<string, unknown>,
): Promise<ManagerStep> {
  const started = Date.now();
  let stepKey: string | null = null;
  const base: ManagerStep = {
    step_index: stepIndex,
    tool: rawTool,
    resolved_tool: null,
    status: 'error',
    verification: 'not_verified',
    result_reference: null,
    error: null,
    duration_ms: 0,
  };
  const finish = async (patch: Partial<ManagerStep>): Promise<ManagerStep> => {
    const step: ManagerStep = { ...base, ...patch, duration_ms: Date.now() - started };
    await recordToolExecution(ctx.db, {
      task_id: ctx.taskId,
      tool_name: rawTool,
      step_index: stepIndex,
      idempotency_key: stepKey,
      input_json: JSON.stringify(rawArgs),
      status: step.status,
      verification: step.verification,
      result_reference: step.result_reference,
      error: step.error,
      duration_ms: step.duration_ms,
      mode: ctx.mode,
    });
    return step;
  };

  const resolved = resolveToolName(rawTool);
  if (!resolved) {
    await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: rawTool, error_code: 'unknown_tool', message: `Tool "${rawTool}" is not registered.`, retryable: false });
    return finish({ status: 'blocked', error: `unknown tool: ${rawTool}` });
  }
  base.resolved_tool = resolved;
  const def = getToolDefinition(resolved) as NonNullable<ReturnType<typeof getToolDefinition>>;
  const validated = validateToolArgs(resolved, rawArgs);
  if (!validated.ok) {
    await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: resolved, error_code: 'validation_failed', message: validated.reason, retryable: false });
    return finish({ status: 'blocked', error: validated.reason });
  }
  const args = validated.args;

  // Phase 4 policy gate: no step executes without a policy decision.
  // Kill switch is re-checked immediately before every write step.
  const killBlocked = def.permission_level !== 'read' && (await isExecutionBlocked(ctx.db));
  const policy = evaluatePolicy({
    tool: resolved,
    mode: ctx.mode,
    approvalValid: ctx.approvalValid,
    killSwitchActive: killBlocked,
  });
  if (policy.result !== 'ALLOWED') {
    await logSecurityEvent(ctx.db, {
      taskId: ctx.taskId,
      eventType: 'policy_denied',
      severity: policy.result === 'DENIED' ? 'medium' : 'low',
      detail: `${resolved}: ${policy.reason}`,
    });
    await bumpCounter(ctx.db, 'security_rejections');
    await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: resolved, error_code: 'policy_denied', message: policy.reason, retryable: false });
    return finish({ status: 'blocked', error: policy.reason });
  }

  // Idempotency: only write tools carry a key; reads are naturally safe.
  const needsKey = def.idempotency_requirement === 'required';
  const key = needsKey
    ? (typeof args.idempotency_key === 'string' && args.idempotency_key
      ? String(args.idempotency_key)
      : deriveIdempotencyKey(ctx.taskId, resolved, actionIdentityFor(resolved, args)))
    : null;
  if (key) stepKey = key;

  const timeoutMs = ctx.timeoutMs ?? def.timeout_ms;
  const maxAttempts = ctx.maxAttempts;

  if (key) {
    const { claimed, record } = await claimIdempotency(ctx.db, key, ctx.taskId, resolved);
    if (!claimed) {
      if (record && record.execution_status === 'succeeded' && record.result_reference) {
        // Duplicate: reconcile by reading the stored resource back.
        const verified = await reconcileExisting(ctx, resolved, record.result_reference, args);
        return finish({
          status: 'duplicate',
          verification: verified ? 'VERIFIED' : 'UNVERIFIED',
          result_reference: record.result_reference,
        });
      }
      if (record && record.execution_status === 'in_progress') {
        const settled = await waitForClaim(ctx.db, key);
        if (settled && settled.execution_status === 'succeeded' && settled.result_reference) {
          const verified = await reconcileExisting(ctx, resolved, settled.result_reference, args);
          return finish({
            status: 'duplicate',
            verification: verified ? 'VERIFIED' : 'UNVERIFIED',
            result_reference: settled.result_reference,
          });
        }
      }
      if (record && record.execution_status === 'failed') {
        // A previous attempt failed: safe to try again with the same key —
        // the side effect never landed.
      } else {
        return finish({ status: 'duplicate_in_progress', error: 'Another execution of this action is in progress.' });
      }
    }
  }

  let lastError: ToolError | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const outcome = await withTimeout(executeToolCall(ctx, resolved, args, key), timeoutMs);
      if (key) await completeIdempotency(ctx.db, key, 'succeeded', outcome.result_reference);
      if (outcome.verification === 'VERIFIED' || outcome.verification === 'not_applicable') {
        return finish({
          status: 'ok',
          verification: outcome.verification,
          result_reference: outcome.result_reference,
        });
      }
      // Write succeeded but verification did not: do not report completed.
      return finish({
        status: 'ok',
        verification: outcome.verification,
        result_reference: outcome.result_reference,
        error: outcome.verification === 'FAILED' ? 'Verification failed: read-back differs.' : 'Verification inconclusive: resource could not be read back.',
      });
    } catch (e) {
      lastError = e instanceof ToolError ? e : new ToolError('upstream_error', e instanceof Error ? e.message : 'unknown error', true);
      if (lastError.code === 'dry_run') {
        if (key) await completeIdempotency(ctx.db, key, 'failed', null);
        return finish({ status: 'dry_run', verification: 'not_verified', error: lastError.message });
      }
      if (lastError.code === 'conflict') {
        if (key) await completeIdempotency(ctx.db, key, 'failed', null);
        await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: resolved, error_code: 'conflict', message: lastError.message, retryable: false });
        return finish({ status: 'blocked', verification: 'not_verified', error: lastError.message });
      }
      if (lastError.code === 'timeout' && key) {
        // Never repeat a possibly-successful write blindly: reconcile first.
        const found = await reconcileAfterTimeout(ctx, resolved, key);
        if (found.found && found.resourceId) {
          const verified = await reconcileExisting(ctx, resolved, found.resourceId, args);
          await completeIdempotency(ctx.db, key, 'succeeded', found.resourceId);
          return finish({
            status: 'ok',
            verification: verified ? 'VERIFIED' : 'UNVERIFIED',
            result_reference: found.resourceId,
            error: 'First attempt timed out; the write had landed and was reconciled.',
          });
        }
        // Live mode (or sandbox miss): do not retry the write blindly.
        if (ctx.mode === 'live') {
          await completeIdempotency(ctx.db, key, 'failed', null);
          await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: resolved, error_code: 'timeout', message: 'Timed out; status unknown, write NOT retried.', retryable: false });
          return finish({ status: 'timeout', verification: 'UNVERIFIED', error: 'Timed out; status unknown, write NOT retried.' });
        }
        // Sandbox miss: the write did not land, so a retry with the same
        // idempotency key is safe.
      }
      // Phase 4 retry classification: only transient failures are retried.
      // Permission/policy denials, validation failures, conflicts, and
      // unknown codes fail closed with no retry.
      const classification = classifyRetry(lastError.code, lastError.message);
      if (!classification.retryable || attempt === maxAttempts) {
        if (key) await completeIdempotency(ctx.db, key, 'failed', null);
        await recordExecutionError(ctx.db, { task_id: ctx.taskId, tool_name: resolved, error_code: lastError.code, message: lastError.message, retryable: classification.retryable });
        return finish({
          status: lastError.code === 'timeout' ? 'timeout' : 'error',
          verification: 'not_verified',
          error: lastError.message,
        });
      }
      // Retryable error with attempts left: exponential backoff with jitter
      // (same idempotency key, so a repeat is still a single side effect).
      await bumpCounter(ctx.db, 'retries');
      await sleep(backoffDelayMs(attempt, ctx.backoffBaseMs));
    }
  }
  return finish({ status: 'error', verification: 'not_verified', error: lastError?.message ?? 'Execution failed.' });
}

async function reconcileExisting(
  ctx: StepContext,
  toolName: string,
  resourceId: string,
  args: Record<string, unknown>,
): Promise<boolean> {
  try {
    if (toolName === 'create_calendar_event') {
      const ev = await ctx.adapters.calendar.getEvent(resourceId);
      return !!ev;
    }
    if (toolName === 'create_email_draft') {
      const draft = await ctx.adapters.gmail.getDraft(resourceId);
      return !!draft;
    }
  } catch {
    return false;
  }
  return false;
}

async function executeToolCall(
  ctx: StepContext,
  toolName: string,
  args: Record<string, unknown>,
  key: string | null,
): Promise<{ result_reference: string | null; verification: VerificationStatus | 'not_applicable' }> {
  const { calendar, gmail } = ctx.adapters;
  switch (toolName) {
    case 'get_calendar_events': {
      const events = await calendar.listEvents({
        start_datetime: args.start_datetime as string | undefined,
        end_datetime: args.end_datetime as string | undefined,
        timezone: args.timezone as string | undefined,
      });
      const parsed = getToolDefinition(toolName)?.output_schema.safeParse({ events });
      if (!parsed?.success) throw new ToolError('upstream_error', 'Adapter returned an invalid event list.', true);
      return { result_reference: null, verification: 'VERIFIED' };
    }
    case 'check_availability':
    case 'detect_conflicts': {
      const events = await calendar.listEvents({
        start_datetime: args.start_datetime as string,
        end_datetime: args.end_datetime as string,
        timezone: args.timezone as string,
      });
      const start = new Date((args.start_datetime as string).length === 16 ? `${args.start_datetime}:00` : (args.start_datetime as string)).getTime();
      const end = new Date((args.end_datetime as string).length === 16 ? `${args.end_datetime}:00` : (args.end_datetime as string)).getTime();
      const overlapping = events.filter((e) => {
        if ((args.exclude_event_id as string | undefined) && e.id === args.exclude_event_id) return false;
        const s = new Date(e.start_datetime.length === 16 ? `${e.start_datetime}:00` : e.start_datetime).getTime();
        const en = new Date(e.end_datetime.length === 16 ? `${e.end_datetime}:00` : e.end_datetime).getTime();
        return s < end && start < en;
      });
      return { result_reference: null, verification: 'VERIFIED' };
    }
    case 'create_calendar_event': {
      const { event } = await calendar.createEvent({
        title: args.title as string,
        description: args.description as string | undefined,
        start_datetime: args.start_datetime as string,
        end_datetime: args.end_datetime as string,
        timezone: args.timezone as string,
        attendees: args.attendees as string[] | undefined,
        idempotency_key: key ?? undefined,
      }, ctx.taskId);
      const v = await verifyCalendarEvent(ctx.db, ctx.adapters, ctx.taskId, toolName, event.id, {
        title: event.title,
        start_datetime: event.start_datetime,
        end_datetime: event.end_datetime,
        timezone: event.timezone,
      });
      return { result_reference: event.id, verification: v.status };
    }
    case 'get_calendar_event': {
      const ev = await calendar.getEvent(args.event_id as string);
      if (!ev) throw new ToolError('not_found', `Calendar event not found: ${args.event_id}`);
      return { result_reference: ev.id, verification: 'VERIFIED' };
    }
    case 'get_email': {
      const email = await gmail.getEmail(args.email_id as string);
      if (!email) throw new ToolError('not_found', `Email not found: ${args.email_id}`);
      return { result_reference: email.id, verification: 'VERIFIED' };
    }
    case 'create_email_draft': {
      const { draft } = await gmail.createDraft({
        recipient: args.recipient as string,
        subject: args.subject as string,
        body: args.body as string,
        source_email_id: args.source_email_id as string | undefined,
        idempotency_key: key ?? undefined,
      }, ctx.taskId);
      const v = await verifyEmailDraft(ctx.db, ctx.adapters, ctx.taskId, toolName, draft.id, {
        recipient: draft.recipient,
        subject: draft.subject,
        body: draft.body,
      });
      return { result_reference: draft.id, verification: v.status };
    }
    case 'get_email_draft': {
      const draft = await gmail.getDraft(args.draft_id as string);
      if (!draft) throw new ToolError('not_found', `Email draft not found: ${args.draft_id}`);
      return { result_reference: draft.id, verification: 'VERIFIED' };
    }
    default:
      throw new ToolError('unknown_tool', `No handler for tool: ${toolName}`);
  }
}

/** Execute a list of materialized actions in order. Stops on the first
 *  critical failure (blocked/error/timeout); remaining steps are skipped. */
export async function executeActions(
  env: Env,
  taskId: string,
  actions: Array<{ tool: string; args: Record<string, unknown> }>,
  options: ManagerOptions = {},
): Promise<ExecutionReport> {
  const db = env.DB;
  const mode = getExecutionMode(env);
  const adapters = options.adapters ?? (mode === 'live' ? await buildLiveAdapters(env, db) : buildSandboxAdapters(db));
  const ctx: StepContext = {
    db,
    taskId,
    mode: adapters.mode,
    adapters,
    timeoutMs: options.timeoutMs,
    maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS_DEFAULT,
    approvalValid: options.approval?.valid ?? true,
    backoffBaseMs: options.backoffBaseMs ?? BACKOFF_BASE_MS,
  };
  const maxOverallMs = options.maxOverallMs ?? MAX_OVERALL_MS_DEFAULT;
  const startedAt = Date.now();
  const steps: ManagerStep[] = [];
  let stopped = false;
  let deadlineExceeded = false;
  for (let i = 0; i < actions.length; i++) {
    if (!stopped && Date.now() - startedAt >= maxOverallMs) {
      deadlineExceeded = true;
      stopped = true;
    }
    if (stopped) {
      const skipped: ManagerStep = {
        step_index: i, tool: actions[i].tool, resolved_tool: resolveToolName(actions[i].tool),
        status: 'skipped', verification: 'not_verified', result_reference: null,
        error: deadlineExceeded ? 'Skipped: overall execution deadline exceeded.' : 'Skipped: an earlier step failed.', duration_ms: 0,
      };
      await recordToolExecution(db, {
        task_id: taskId, tool_name: actions[i].tool, step_index: i,
        status: 'skipped', verification: 'not_verified', error: skipped.error, mode: ctx.mode,
      });
      steps.push(skipped);
      continue;
    }
    const step = await runOneStep(ctx, i, actions[i].tool, actions[i].args);
    steps.push(step);
    if (step.status === 'blocked' || step.status === 'error' || step.status === 'timeout') {
      stopped = true;
    }
  }
  const writeSteps = steps.filter((s) => {
    const def = s.resolved_tool ? getToolDefinition(s.resolved_tool) : null;
    return def?.permission_level === 'external_write';
  });
  const anyDryRun = steps.some((s) => s.status === 'dry_run');
  const allOk = steps.length > 0 && steps.every((s) => s.status === 'ok' || s.status === 'duplicate');
  const allVerified = writeSteps.length === 0 || writeSteps.every((s) => s.verification === 'VERIFIED');
  let overall: ExecutionReport['overall'];
  if (anyDryRun && steps.every((s) => s.status === 'dry_run')) overall = 'dry_run';
  else if (allOk && allVerified) overall = 'completed';
  else if (steps.some((s) => s.status === 'ok' || s.status === 'duplicate')) overall = 'partial';
  else overall = 'failed';
  return {
    task_id: taskId,
    mode: ctx.mode,
    overall,
    verified: overall === 'completed',
    dry_run: overall === 'dry_run',
    steps,
  };
}

export type ApprovedPlanInput =
  | {
      kind: 'structured';
      plan: StructuredPlan;
      extraction: { date: string | null; time: string | null; duration_minutes: number | null; summary: string };
      classification?: { category: string };
    }
  | { kind: 'legacy'; plan: Plan };

/** Execute an APPROVED plan for a task. The caller must have checked
 *  approval + kill switch; this function re-checks both defensively.
 *  Updates the persistent task state and audits the outcome. */
export async function executeApprovedPlan(
  env: Env,
  task: TaskRow,
  input: ApprovedPlanInput,
  options: ManagerOptions = {},
): Promise<ExecutionReport> {
  const db = env.DB;
  if (await killSwitchOn(db)) {
    // Policy denial, not a generic failure: the task was refused by the
    // policy engine (kill switch), so persist 'policy_denied' — never
    // conflate it with 'failed' or with human approval.
    if (canSetTaskStatus(task.status, 'policy_denied')) {
      await updateTask(db, task.id, { status: 'policy_denied' });
      await audit(db, task.id, 'policy_denied', 'kill switch active at execution time');
    }
    return {
      task_id: task.id,
      mode: getExecutionMode(env),
      overall: 'failed',
      verified: false,
      dry_run: false,
      steps: [{
        step_index: 0, tool: '', resolved_tool: null, status: 'blocked',
        verification: 'not_verified', result_reference: null,
        error: 'kill switch active', duration_ms: 0,
      }],
    };
  }
  if (task.status !== 'awaiting_approval') {
    return {
      task_id: task.id,
      mode: getExecutionMode(env),
      overall: 'failed',
      verified: false,
      dry_run: false,
      steps: [{
        step_index: 0, tool: '', resolved_tool: null, status: 'blocked',
        verification: 'not_verified', result_reference: null,
        error: 'approval required before execute', duration_ms: 0,
      }],
    };
  }
  // Phase 4: the approval must exist, be unexpired, and still match the
  // task's current payload hash. It is consumed (one-time use) before any
  // side effect runs.
  const approval = await verifyTaskApproval(db, task);
  if (!approval.valid) {
    await audit(db, task.id, 'approval_rejected', approval.reason);
    return {
      task_id: task.id,
      mode: getExecutionMode(env),
      overall: 'failed',
      verified: false,
      dry_run: false,
      steps: [{
        step_index: 0, tool: '', resolved_tool: null, status: 'blocked',
        verification: 'not_verified', result_reference: null,
        error: `approval invalid: ${approval.reason}`, duration_ms: 0,
      }],
    };
  }
  if (approval.request) await markApprovalUsed(db, approval.request.id);
  const timezone = env.TIMEZONE || 'Asia/Makassar';
  const actions =
    input.kind === 'structured'
      ? materializeStructuredPlan(input.plan, input.extraction, { subject: task.subject, sender: task.sender, timezone })
      : normalizeLegacyPlan(input.plan, task, timezone);
  const runStartedAt = new Date().toISOString();
  const report = await executeActions(env, task.id, actions, { ...options, approval: { valid: true } });
  if (report.overall === 'completed') {
    await updateTask(db, task.id, { status: 'verified' });
    await audit(db, task.id, 'executed', `mode=${report.mode} verified=true steps=${report.steps.length}`);
    await audit(db, task.id, 'verified', `mode=${report.mode} all_side_effects_verified=true`);
  } else if (report.overall === 'partial') {
    await updateTask(db, task.id, { status: 'executed' });
    await audit(db, task.id, 'executed', `mode=${report.mode} partial steps=${report.steps.map((s) => `${s.tool}:${s.status}`).join(',')}`);
  } else if (report.overall === 'dry_run') {
    await updateTask(db, task.id, { status: 'executed' });
    await audit(db, task.id, 'executed', `mode=${report.mode} dry_run=true tools=${report.steps.map((s) => s.tool).join(',')}`);
  } else {
    // Failed: distinguish a policy denial (every step refused by the
    // policy engine, e.g. kill switch flipped mid-run) from a generic
    // execution failure. Only errors recorded during THIS run count, so
    // an old denial cannot mislabel a new failure. A policy-denied task
    // is 'policy_denied', not 'failed' — different states, different
    // remedies.
    const errors = await listExecutionErrors(db, task.id);
    const policyDenied = errors.some((e) => e.error_code === 'policy_denied' && (e.created_at ?? '') >= runStartedAt);
    const nextStatus = policyDenied && canSetTaskStatus(task.status, 'policy_denied') ? 'policy_denied' : 'failed';
    await updateTask(db, task.id, { status: nextStatus });
    await audit(db, task.id, nextStatus === 'policy_denied' ? 'policy_denied' : 'execution_failed', `mode=${report.mode} steps=${report.steps.map((s) => `${s.tool}:${s.status}:${s.error ?? ''}`).join(' | ')}`);
  }
  return report;
}

export { listToolExecutions };
