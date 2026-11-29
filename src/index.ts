// InboxPilot — Cloudflare Worker entry point (fresh implementation).
// Routes: Phase 1 classic flow + Phase 2 Agent Core + Phase 3 execution +
// Phase 4 security & reliability. No side effects in agent-run. Email is
// untrusted input throughout; approval endpoints are human-facing only.
import type { Env, TaskRow } from './types';
import {
  audit,
  getTask,
  getTaskByKey,
  insertTask,
  listAudit,
  listTasks,
  newTaskId,
  publicTask,
  updateTask,
} from './lib/db.ts';
import { validateExtraction, validatePlan } from './lib/safety.ts';
import { extractDeterministic, extractWithGemini } from './lib/gemini.ts';
import { buildPlan } from './lib/planner.ts';
import { verifyExecution } from './lib/tools.ts';
import {
  buildRiskPreview,
  eventsOverlap,
  type RiskPreview,
} from './lib/security/risk.ts';
import { materializeStructuredPlan, normalizeLegacyPlan } from './lib/exec/manager.ts';
import { safeJson } from './lib/db.ts';
import { listToolDefinitions } from './lib/exec/registry.ts';
import {
  getExecutionMode,
  buildLiveAdapters,
  buildSandboxAdapters,
  ToolError,
} from './lib/exec/adapters.ts';
import { executeApprovedPlan } from './lib/exec/manager.ts';
import { listToolExecutions, listVerifications } from './lib/exec/repository.ts';
import { classifyEmail } from './lib/agent/classifier.ts';
import { extractFacts } from './lib/agent/extractor.ts';
import { boundBody, buildContext } from './lib/agent/context.ts';
import { buildStructuredPlan } from './lib/agent/planner.ts';
import { StructuredPlanSchema, ExtractionSchema } from './lib/agent/schemas.ts';
import { canTransition, isTerminal, normalizeState } from './lib/agent/stateMachine.ts';
import { agentStateOf, listTransitions, recordTransition, saveAgentResult } from './lib/agent/repository.ts';
import { canSetTaskStatus } from './lib/agent/stateMachine.ts';
import { analyzeContent } from './lib/security/injection.ts';
import {
  approveApprovalRequest,
  computePayloadHash,
  createApprovalRequest,
  getLatestApprovalRequest,
  rejectApprovalRequest,
  supersedeTaskApprovals,
  verifyTaskApproval,
} from './lib/security/approval.ts';
import {
  getKillSwitchDetail,
  getKillSwitchState,
  isAccountBlocked,
  isExecutionBlocked,
  setKillSwitchState,
} from './lib/security/killswitch.ts';
import { logAuthFailureSampled, logUnprotectedAdminSampled, requireAdminAuth } from './lib/security/admin.ts';
import { analyzeRecovery, runRecovery } from './lib/security/recovery.ts';
import { collectMetrics, listSecurityEvents, logSecurityEvent } from './lib/security/monitor.ts';
import { verifyAuditChain } from './lib/security/audit-chain.ts';
import { DASHBOARD_HTML } from './dashboard.ts';
import {
  INGEST_MAX_BODY_BYTES,
  clientIp,
  ingestRateLimiter,
  oauthRateLimiter,
  readJsonLimited,
} from './lib/security/ratelimit.ts';
import {
  OAUTH_PURPOSE,
  OAUTH_SCOPES,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_SECONDS,
  OAUTH_VERIFIER_COOKIE,
  allowedOAuthOrigin,
  cleanupExpiredOAuthStates,
  clearOAuthCookie,
  consumeOAuthState,
  createOAuthState,
  getGoogleConnectionStatus,
  oauthCookie,
  parseCookies,
  pkceChallenge,
  randomBase64Url,
  sha256Hex,
  statesMatch,
} from './lib/security/oauth.ts';

type Handler = (req: Request, env: Env, params: Record<string, string>) => Promise<Response>;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function err(message: string, status = 400): Response {
  return json({ ok: false, error: message }, status);
}

/** Server-side admin gate (Phase 5.2, fail closed) for every sensitive
 *  operation: admin mutations AND all task/audit/metrics/security reads.
 *  Returns null when the call may proceed, or an error response.
 *  ADMIN_TOKEN must be configured AND presented (Bearer token or X-Admin-Token);
 *  anything else is refused with 401 — in every execution mode. There is
 *  no unauthenticated fallback: the deployed Worker is production, and
 *  sandbox mode only changes which Google adapters run, never who may
 *  call. Failed calls are logged as security events (auth_failure when a
 *  token is configured, admin_unprotected when none is) so the dashboard
 *  warning reflects real backend state. The caller must include
 *  `admin_auth` in its success response so the dashboard can show the
 *  auth posture honestly. */
async function adminGate(
  req: Request,
  env: Env,
  action: string,
): Promise<{ res: Response } | { mode: 'token' }> {
  const admin = requireAdminAuth(req, env);
  if (!admin.ok) {
    // Phase 5.3, B2: sample the failure logging (per IP+action, global
    // cap) so a flood of bad requests cannot exhaust D1/write quotas.
    // The 401 itself is never sampled.
    if (!env.ADMIN_TOKEN) await logUnprotectedAdminSampled(env.DB, clientIp(req), action);
    else await logAuthFailureSampled(env.DB, clientIp(req), action);
    return { res: err(admin.error ?? 'admin token required', admin.status ?? 401) };
  }
  return { mode: admin.mode };
}

/** Attach both OAuth cookie-clearing headers to a response. Every
 *  callback outcome clears state + verifier, success or failure —
 *  except the pre-validation config error, where the flow is preserved
 *  so the operator can retry the same callback after fixing config. */
function clearOAuthCookies(res: Response): Response {
  res.headers.append('Set-Cookie', clearOAuthCookie(OAUTH_STATE_COOKIE));
  res.headers.append('Set-Cookie', clearOAuthCookie(OAUTH_VERIFIER_COOKIE));
  return res;
}

/** Redirect the browser back to the dashboard after an OAuth callback
 *  outcome, with both cookies cleared. `params` is a fixed allowlist
 *  string built by the caller (never reflected user input). Built with
 *  `new Response` (not Response.redirect) because redirect responses
 *  have immutable headers and the cookies must be appended. */
function oauthRedirect(origin: string, params: string): Response {
  const res = new Response(null, { status: 302, headers: { Location: `${origin}/?${params}` } });
  return clearOAuthCookies(res);
}

/** Tool names declared by a stored plan (structured required_tools or
 *  legacy actions), for binding an approval request to its payload. */
function planToolNames(planJson: string | null): string[] {
  try {
    const p = JSON.parse(planJson ?? 'null') as {
      required_tools?: unknown;
      actions?: Array<{ tool?: unknown }>;
    };
    if (Array.isArray(p?.required_tools)) {
      return (p.required_tools as unknown[]).filter((t): t is string => typeof t === 'string');
    }
    if (Array.isArray(p?.actions)) {
      return p.actions.map((a) => String(a.tool ?? '')).filter(Boolean);
    }
  } catch {
    // Corrupt plan: no tools declared; the execute path rejects it anyway.
  }
  return [];
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function route(method: string, pattern: string, handler: Handler) {
  const parts = pattern.split('/').filter(Boolean);
  return (m: string, path: string): Handler | null => {
    if (m !== method) return null;
    const segs = path.split('/').filter(Boolean);
    if (segs.length !== parts.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith(':')) params[parts[i].slice(1)] = decodeURIComponent(segs[i]);
      else if (parts[i] !== segs[i]) return null;
    }
    return (req: Request, env: Env) => handler(req, env, params);
  };
}

const routes = [
  route('GET', '/api/health', async (req, env) => {
    // Public, minimal by design: liveness + the two facts the login
    // screen needs (execution mode, whether an admin token is configured).
    // No task, audit, metric or secret data is exposed here.
    return json({ ok: true, service: "inboxpilot", time: new Date().toISOString(), mode: getExecutionMode(env), admin_configured: !!env.ADMIN_TOKEN });
  }),

  route('POST', '/api/ingest', async (req, env) => {
    // G-07: rate limit + size cap, enforced before any parsing or storage.
    // A flooded client gets 429 (with Retry-After); an oversized body gets
    // 413 without ever being parsed.
    const limit = ingestRateLimiter.check(clientIp(req));
    if (!limit.allowed) {
      return new Response(JSON.stringify({ ok: false, error: 'rate limit exceeded' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': String(limit.retryAfterSeconds) },
      });
    }
    // Account-level kill switch stops new task execution; the execution
    // scope alone does not block intake (ingest is storage, not a side
    // effect).
    if (await isAccountBlocked(env.DB)) return err('kill switch active (account)', 503);
    const parsed = await readJsonLimited(req, INGEST_MAX_BODY_BYTES);
    if (!parsed.ok) {
      return err(
        parsed.reason === 'too_large' ? 'request body too large' : 'invalid JSON',
        parsed.reason === 'too_large' ? 413 : 400,
      );
    }
    const body = parsed.body;
    const subject = String(body.subject ?? '').slice(0, 500);
    const sender = String(body.from ?? body.sender ?? '').slice(0, 254);
    const rawBody = String(body.body ?? '');
    const key = String(body.idempotency_key ?? '');
    if (!key || !subject || !sender) return err('idempotency_key, subject and from are required');
    const existing = await getTaskByKey(env.DB, key);
    if (existing) {
      return json({ ok: true, deduplicated: true, task: publicTask(existing) });
    }
    const id = newTaskId();
    await insertTask(env.DB, { id, idempotency_key: key, subject, sender, body: boundBody(rawBody), status: 'received' });
    // Phase 4: graded injection analysis (normalization + structure +
    // weighted scoring) with a security event for anything suspicious.
    // Ingest itself is never blocked — the task is quarantined at agent-run.
    const analysis = analyzeContent(rawBody);
    await audit(env.DB, id, 'email_received', `subject=${subject} injection_flagged=${analysis.severity !== 'none'} injection_severity=${analysis.severity}`);
    if (analysis.severity !== 'none') {
      await audit(env.DB, id, 'injection_flagged', analysis.signals.map((s) => `${s.category}:${s.match}`).join('; '));
      await logSecurityEvent(env.DB, {
        taskId: id,
        eventType: 'prompt_injection',
        severity: analysis.severity === 'high' ? 'high' : 'low',
        detail: `signals: ${analysis.signals.map((s) => s.category).join(',')}`,
      });
    }
    const task = await getTask(env.DB, id);
    return json({ ok: true, task: publicTask(task as TaskRow) }, 201);
  }),

  route('POST', '/api/tasks/:id/extract', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'extract');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const gem = await extractWithGemini(env, task.subject, task.sender, task.body);
    let extraction = gem.extraction;
    let source: 'gemini' | 'fallback' = 'gemini';
    if (!gem.ok || !extraction) {
      extraction = extractDeterministic(task.subject, task.body, new Date(task.created_at), env.TIMEZONE || 'Asia/Makassar');
      source = 'fallback';
    }
    const valid = validateExtraction(extraction);
    if (!valid) return err('extraction failed validation', 500);
    await updateTask(env.DB, id, { extraction_json: JSON.stringify(valid), status: 'extracted' });
    await audit(env.DB, id, 'extracted', `source=${source} intent=${valid.intent}`);
    return json({ ok: true, source, extraction: valid });
  }),

  route('POST', '/api/tasks/:id/plan', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'plan');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    if (!task.extraction_json) return err('run extract first', 400);
    let extraction;
    try {
      extraction = JSON.parse(task.extraction_json);
    } catch {
      return err('stored extraction corrupt', 500);
    }
    const valid = validateExtraction(extraction);
    if (!valid) return err('stored extraction invalid', 500);
    const plan = buildPlan(valid);
    const checked = validatePlan(plan);
    if (!checked) return err('plan failed validation', 500);
    await updateTask(env.DB, id, { plan_json: JSON.stringify(checked), status: 'planned' });
    await audit(env.DB, id, 'planned', `tools=${checked.required_tools.join(',')}`);
    return json({ ok: true, plan: checked });
  }),

  route('POST', '/api/tasks/:id/approve', async (req, env, { id }) => {
    // Phase 5.1: approving is a sensitive admin operation — server-side
    // authentication (mode-aware: token required, sandbox without a token
    // is allowed but flagged and logged, live without a token is refused).
    const gate = await adminGate(req, env, 'approve');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    if (task.status !== 'planned' && task.status !== 'awaiting_approval') return err('task must be planned before approval', 400);
    const body = await readJson(req);
    const by = String(body.approved_by ?? 'user');
    const expiresInSeconds = typeof body.expires_in_seconds === 'number' ? body.expires_in_seconds : undefined;
    let request;
    if (typeof body.approval_request_id === 'string') {
      // Approve an existing pending request (created via /approval-requests).
      const r = await approveApprovalRequest(env.DB, body.approval_request_id, by);
      if (!r.ok) return err(r.reason ?? 'cannot approve', 400);
      request = r.request as NonNullable<typeof r.request>;
    } else {
      // Fresh approval cycle, bound to this task's current payload: any
      // open request is superseded, then a new one is created and approved.
      await supersedeTaskApprovals(env.DB, id);
      const payloadHash = await computePayloadHash(task.plan_json, task.extraction_json);
      const created = await createApprovalRequest(env.DB, {
        taskId: id,
        action: 'execute_plan',
        toolNames: planToolNames(task.plan_json),
        payloadHash,
        requestedBy: by,
        expiresInSeconds,
      });
      const r = await approveApprovalRequest(env.DB, created.id, by);
      if (!r.ok) return err(r.reason ?? 'cannot approve', 400);
      request = r.request as NonNullable<typeof r.request>;
    }
    // Backward compatibility: the legacy approvals table still gets a row.
    await env.DB.prepare('INSERT INTO approvals (task_id, approved_by, approved_at) VALUES (?, ?, ?)')
      .bind(id, by, new Date().toISOString())
      .run();
    await updateTask(env.DB, id, { status: 'awaiting_approval' });
    await audit(env.DB, id, 'approved', `by=${by} request=${request.id} expires=${request.expires_at}`);
    return json({ ok: true, admin_auth: gate.mode, approval: { task_id: id, approved_by: by, approval_request_id: request.id, expires_at: request.expires_at } });
  }),

  route('POST', '/api/tasks/:id/approval-requests', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'approval-request');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    if (task.status !== 'planned' && task.status !== 'awaiting_approval') return err('task must be planned before approval', 400);
    const body = await readJson(req);
    const requestedBy = String(body.requested_by ?? 'user');
    const expiresInSeconds = typeof body.expires_in_seconds === 'number' ? body.expires_in_seconds : undefined;
    const payloadHash = await computePayloadHash(task.plan_json, task.extraction_json);
    const request = await createApprovalRequest(env.DB, {
      taskId: id,
      action: 'execute_plan',
      toolNames: planToolNames(task.plan_json),
      payloadHash,
      requestedBy,
      expiresInSeconds,
    });
    await audit(env.DB, id, 'approval_requested', `request=${request.id} expires=${request.expires_at}`);
    return json({ ok: true, admin_auth: gate.mode, approval_request: request }, 201);
  }),

  route('GET', '/api/tasks/:id/approval', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'approval:read');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const request = await getLatestApprovalRequest(env.DB, id);
    return json({ ok: true, approval_request: request });
  }),

  route('POST', '/api/tasks/:id/reject', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'reject');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const body = await readJson(req);
    const by = String(body.rejected_by ?? 'user');
    let request;
    if (typeof body.approval_request_id === 'string') {
      const r = await rejectApprovalRequest(env.DB, body.approval_request_id, by);
      if (!r.ok) return err(r.reason ?? 'cannot reject', 400);
      request = r.request;
    } else {
      const latest = await getLatestApprovalRequest(env.DB, id);
      if (!latest || latest.status !== 'pending') return err('no pending approval request', 400);
      const r = await rejectApprovalRequest(env.DB, latest.id, by);
      if (!r.ok) return err(r.reason ?? 'cannot reject', 400);
      request = r.request;
    }
    await audit(env.DB, id, 'approval_rejected', `by=${by} request=${request?.id}`);
    return json({ ok: true, admin_auth: gate.mode, approval_request: request });
  }),

  route('GET', '/api/tasks/:id/recovery', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'recovery:read');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const analysis = await analyzeRecovery(env.DB, id);
    if (!analysis) return err('task not found', 404);
    return json({ ok: true, recovery: analysis });
  }),

  route('POST', '/api/tasks/:id/recover', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'recover');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const mode = getExecutionMode(env);
    const result = await runRecovery(env.DB, id, mode, env);
    if (!result) return err('task not found', 404);
    await audit(env.DB, id, 'recovery_run', `safe_to_resume=${result.safe_to_resume} reconciled=${result.reconciled.length} unresolved=${result.unresolved.length}`);
    return json({ ok: true, admin_auth: gate.mode, recovery: result });
  }),

  route('GET', '/api/audit/verify', async (req, env) => {
    const gate = await adminGate(req, env, 'audit:verify');
    if ('res' in gate) return gate.res;
    const verification = await verifyAuditChain(env.DB);
    return json({ ok: true, ...verification });
  }),

  route('GET', '/api/metrics', async (req, env) => {
    const gate = await adminGate(req, env, 'metrics:read');
    if ('res' in gate) return gate.res;
    const metrics = await collectMetrics(env.DB);
    return json({ ok: true, metrics });
  }),

  route('GET', '/api/security/events', async (req, env) => {
    const gate = await adminGate(req, env, 'security:read');
    if ('res' in gate) return gate.res;
    const url = new URL(req.url);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? '50') || 50));
    const events = await listSecurityEvents(env.DB, limit);
    return json({ ok: true, events });
  }),

  route('POST', '/api/tasks/:id/execute', async (req, env, { id }) => {
    if (await isExecutionBlocked(env.DB)) return err('kill switch active', 503);
    // Phase 5.1: executing is a sensitive admin operation — same
    // mode-aware server-side gate as approve / kill-switch.
    const gate = await adminGate(req, env, 'execute');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    if (task.status !== 'awaiting_approval') return err('approval required before execute', 403);
    if (!task.plan_json) return err('no plan stored', 400);
    // Phase 4: the approval must be valid, unexpired, and bound to the
    // task's current payload. The manager re-verifies and consumes it.
    const approval = await verifyTaskApproval(env.DB, task);
    if (!approval.valid) return err(`approval invalid: ${approval.reason}`, 403);
    let rawPlan: unknown;
    try {
      rawPlan = JSON.parse(task.plan_json);
    } catch {
      return err('stored plan corrupt', 500);
    }
    // Phase 1 plans carry an actions array; Phase 2 structured plans carry
    // required_tools only. Both go through the Phase 3 execution manager.
    let report;
    if (rawPlan && typeof rawPlan === 'object' && Array.isArray((rawPlan as Record<string, unknown>).actions)) {
      const plan = validatePlan(rawPlan);
      if (!plan) return err('stored plan invalid', 500);
      report = await executeApprovedPlan(env, task, { kind: 'legacy', plan });
    } else {
      if (!task.extraction_json) return err('no extraction stored', 400);
      let extraction: unknown;
      try {
        extraction = JSON.parse(task.extraction_json);
      } catch {
        return err('stored extraction corrupt', 500);
      }
      const ext = extraction as Record<string, unknown>;
      const structured = rawPlan as { summary?: string; required_tools?: unknown; clarification_needed?: boolean; clarification_questions?: unknown };
      if (!Array.isArray(structured.required_tools)) return err('stored plan invalid', 500);
      report = await executeApprovedPlan(env, task, {
        kind: 'structured',
        plan: {
          summary: typeof structured.summary === 'string' ? structured.summary : '',
          required_tools: structured.required_tools as Array<'calendar.check_conflict' | 'calendar.create_event' | 'gmail.create_draft'>,
          clarification_needed: structured.clarification_needed === true,
          clarification_questions: Array.isArray(structured.clarification_questions) ? (structured.clarification_questions as string[]) : [],
        },
        extraction: {
          date: (ext.date as string | null) ?? null,
          time: (ext.time as string | null) ?? null,
          duration_minutes: (ext.duration_minutes as number | null) ?? null,
          summary: typeof ext.summary === 'string' ? ext.summary : task.subject,
        },
      });
    }
    return json({
      ok: true,
      admin_auth: gate.mode,
      dry_run: report.dry_run,
      overall: report.overall,
      verified: report.verified,
      mode: report.mode,
      results: report.steps,
    });
  }),

  route('POST', '/api/tasks/:id/verify', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'verify');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    // Phase 3 verification records are authoritative when present.
    const verifications = await listVerifications(env.DB, id);
    if (verifications.length > 0) {
      const statuses = verifications.map((v) => v.status);
      if (statuses.every((s) => s === 'VERIFIED')) {
        await updateTask(env.DB, id, { status: 'verified' });
        await audit(env.DB, id, 'verified', `verified=true records=${verifications.length}`);
        return json({ ok: true, verified: true, status: 'verified', checked: verifications.map((v) => `${v.resource_type}:${v.resource_id}`), note: 'All side effects independently verified.' });
      }
      if (statuses.some((s) => s === 'FAILED')) {
        return json({ ok: true, verified: false, status: 'failed', checked: verifications.map((v) => `${v.resource_type}:${v.status}`), note: 'At least one side effect failed verification.' });
      }
      return json({ ok: true, verified: false, status: 'not_verified', checked: verifications.map((v) => `${v.resource_type}:${v.status}`), note: 'Some side effects could not be read back — not verified as completed.' });
    }
    const entries = await listAudit(env.DB, 100);
    const execEntries = (entries as Array<{ task_id: string; action: string; detail: string }>).filter(
      (e) => e.task_id === id && e.action === 'executed',
    );
    if (execEntries.length === 0) {
      return json({ ok: true, verified: false, status: 'not_verified', note: 'No execution recorded for this task.' });
    }
    const dryRun = execEntries[0].detail.includes('dry_run=true');
    if (dryRun) {
      const verification = verifyExecution([
        { tool: 'dry_run', status: 'dry_run' as const, detail: '', verified: false },
      ]);
      await audit(env.DB, id, 'verified', `verified=${verification.verified}`);
      return json({ ok: true, ...verification });
    }
    // Phase 1 (G-17): a bare 'executed' audit row is NOT independent
    // verification. Legacy executions (pre-Phase-3, no verification
    // records) must never be reported verified from the audit row alone.
    // The task status is left untouched, so previously stored states keep
    // working; only this endpoint's claim changes.
    await audit(env.DB, id, 'verified', 'verified=false legacy_no_records');
    return json({ ok: true, verified: false, status: 'not_verified', checked: ['executed'], note: 'Legacy execution record found, but no independent verification records exist — the task cannot be confirmed verified.' });
  }),

  route('GET', '/api/tools', async (req, env) => {
    const gate = await adminGate(req, env, 'tools:read');
    if ('res' in gate) return gate.res;
    return json({ ok: true, tools: listToolDefinitions() });
  }),

  route('GET', '/api/execution/mode', async (req, env) => {
    const gate = await adminGate(req, env, 'mode:read');
    if ('res' in gate) return gate.res;
    return json({ ok: true, mode: getExecutionMode(env) });
  }),

  route('GET', '/api/tasks/:id/executions', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'executions:read');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const executions = await listToolExecutions(env.DB, id);
    const verifications = await listVerifications(env.DB, id);
    return json({ ok: true, task_id: id, executions, verifications });
  }),

  route('GET', '/api/tasks/:id', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'tasks:read');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    return json({ ok: true, task: publicTask(task) });
  }),

  // Feature 6.1 — Action Risk Preview (read-only). Computes a
  // deterministic preview of what the stored plan would do, from the
  // same materialization the executor uses — no execution, no approval
  // creation, no D1 writes of any kind. Conflict data comes from a
  // read-only calendar list through the existing adapters (sandbox:
  // seeded events; live: real calendar, GET only). Missing data degrades
  // to Unknown / Not assessed, never to invented values.
  route('GET', '/api/tasks/:id/risk-preview', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'risk-preview');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const timezone = env.TIMEZONE ?? 'Asia/Makassar';
    const planRaw = safeJson(task.plan_json ?? '');
    const extractionRaw = safeJson(task.extraction_json ?? '');
    // Structured plan (Phase 2+): validated by zod; a legacy plan
    // (Phase 1, actions array) is detected separately. An extraction
    // that fails zod validation (older stored shape) falls back to a
    // loose structural read — the preview only needs date/time/duration/
    // summary, and must degrade to Unknown rather than crash.
    const planParse = StructuredPlanSchema.safeParse(planRaw);
    const structured = planParse.success ? planParse.data : null;
    const legacy =
      !structured && planRaw && typeof planRaw === 'object' && Array.isArray((planRaw as { actions?: unknown }).actions)
        ? (planRaw as { summary?: string; actions: Array<{ tool: string; args: Record<string, unknown> }> })
        : null;
    const extParse = ExtractionSchema.safeParse(extractionRaw);
    const extraction =
      extParse.success
        ? extParse.data
        : extractionRaw && typeof extractionRaw === 'object' && typeof (extractionRaw as { summary?: unknown }).summary === 'string'
          ? {
              date: typeof (extractionRaw as { date?: unknown }).date === 'string' ? (extractionRaw as { date: string }).date : null,
              time: typeof (extractionRaw as { time?: unknown }).time === 'string' ? (extractionRaw as { time: string }).time : null,
              duration_minutes: typeof (extractionRaw as { duration_minutes?: unknown }).duration_minutes === 'number'
                ? (extractionRaw as { duration_minutes: number }).duration_minutes
                : null,
              summary: (extractionRaw as { summary: string }).summary,
            }
          : null;

    let materialized: Array<{ tool: string; args: Record<string, unknown> }> | null = null;
    if (structured && extraction) {
      try {
        materialized = materializeStructuredPlan(structured, extraction, { timezone, sender: task.sender, subject: task.subject });
      } catch {
        materialized = null;
      }
    } else if (legacy) {
      try {
        materialized = normalizeLegacyPlan(legacy as never, { subject: task.subject, sender: task.sender }, timezone);
      } catch {
        materialized = null;
      }
    }

    let conflicts: RiskPreview['conflicts'] = {
      status: 'skipped',
      events: [],
      reason: 'No time range in the extraction — nothing to check against.',
    };
    const conflictAction = materialized?.find((a) => a.tool === 'detect_conflicts');
    if (conflictAction) {
      try {
        const mode = getExecutionMode(env);
        const adapters = mode === 'live' ? await buildLiveAdapters(env, env.DB) : buildSandboxAdapters(env.DB);
        const start = String(conflictAction.args.start_datetime);
        const end = String(conflictAction.args.end_datetime);
        const events = await adapters.calendar.listEvents({ start_datetime: start, end_datetime: end });
        const overlapping = events
          .filter((e) => eventsOverlap(start, end, e.start_datetime, e.end_datetime))
          .map((e) => ({ title: e.title, start_datetime: e.start_datetime, end_datetime: e.end_datetime }));
        conflicts = {
          status: 'checked',
          events: overlapping,
          reason: overlapping.length
            ? `${overlapping.length} overlapping event(s) in the proposed window.`
            : 'No overlapping events in the proposed window.',
        };
      } catch (e) {
        const dryRun = e instanceof ToolError && e.code === 'dry_run';
        conflicts = {
          status: 'not_assessed',
          events: [],
          reason: dryRun
            ? 'Google account not connected (live mode) — connect Google to check conflicts.'
            : 'Calendar could not be reached — conflicts not assessed.',
        };
      }
    }

    const preview = buildRiskPreview({
      taskId: id,
      plan: structured,
      legacyPlan: legacy,
      extraction,
      subject: task.subject,
      sender: task.sender,
      timezone,
      conflicts,
      materialized: materialized ?? undefined,
    });
    return json({ ok: true, preview, admin_auth: 'token' });
  }),

  route('GET', '/api/tasks', async (req, env) => {
    const gate = await adminGate(req, env, 'tasks:read');
    if ('res' in gate) return gate.res;
    const tasks = await listTasks(env.DB);
    return json({ ok: true, tasks: tasks.map(publicTask) });
  }),

  route('GET', '/api/audit', async (req, env) => {
    const gate = await adminGate(req, env, 'audit:read');
    if ('res' in gate) return gate.res;
    const entries = await listAudit(env.DB);
    return json({ ok: true, entries });
  }),

  route('GET', '/api/admin/kill-switch', async (req, env) => {
    const gate = await adminGate(req, env, 'kill-switch:read');
    if ('res' in gate) return gate.res;
    const state = await getKillSwitchState(env.DB);
    const detail = await getKillSwitchDetail(env.DB);
    const mode = getExecutionMode(env);
    return json({
      ok: true,
      kill_switch: state.execution ? '1' : '0',
      account: state.account,
      execution: state.execution,
      // Per-scope persisted detail: who changed it last and when, so the
      // dashboard can state the meaning unambiguously instead of "MATI".
      scopes: detail,
      mode,
      admin_protected: true,
      admin_auth: 'token_configured',
    });
  }),

  route('POST', '/api/admin/kill-switch', async (req, env) => {
    // Phase 5.1: mode-aware server-side admin auth (see security/admin.ts).
    const gate = await adminGate(req, env, 'kill-switch');
    if ('res' in gate) return gate.res;
    const body = await readJson(req);
    const on = body.enabled === true || body.enabled === '1' || body.enabled === 1;
    const scope = body.scope === 'account' ? 'account' : 'execution';
    const actor = String(body.actor ?? 'admin');
    const reason = String(body.reason ?? '');
    const change = await setKillSwitchState(env.DB, scope, on, actor, reason);
    return json({
      ok: true,
      admin_auth: gate.mode,
      kill_switch: change.enabled ? '1' : '0',
      scope: change.scope,
      enabled: change.enabled,
      state_persisted: change.state_persisted,
      paused: change.paused,
      restored: change.restored,
      admin_protected: gate.mode === 'token',
    });
  }),

  // Phase 6.0 — hardened OAuth start (B1 fix). Admin-gated: the
  // dashboard uses fetch-then-navigate with the admin token, because a
  // plain browser navigation cannot carry a Bearer token. Rate-limited,
  // pinned redirect origin, CSPRNG state + PKCE challenge, HttpOnly
  // __Host- cookies, bounded cleanup of expired state rows.
  route('GET', '/api/oauth/google/start', async (req, env) => {
    const gate = await adminGate(req, env, 'oauth:start');
    if ('res' in gate) return gate.res;
    const limit = oauthRateLimiter.check(clientIp(req));
    if (!limit.allowed) {
      return new Response(JSON.stringify({ ok: false, error: 'rate limited' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': String(limit.retryAfterSeconds) },
      });
    }
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) return err('Google OAuth client not configured', 400);
    const url = new URL(req.url);
    if (!allowedOAuthOrigin(url.origin, env.OAUTH_ALLOWED_ORIGINS)) {
      return err('redirect origin not allowed', 400);
    }
    await cleanupExpiredOAuthStates(env.DB);
    const { state } = await createOAuthState(env.DB);
    const verifier = randomBase64Url(32);
    const challenge = await pkceChallenge(verifier);
    const redirectUri = `${url.origin}/api/oauth/google/callback`;
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', clientId);
    auth.searchParams.set('redirect_uri', redirectUri);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', OAUTH_SCOPES.join(' '));
    auth.searchParams.set('access_type', 'offline');
    auth.searchParams.set('prompt', 'consent');
    auth.searchParams.set('state', state);
    auth.searchParams.set('code_challenge', challenge);
    auth.searchParams.set('code_challenge_method', 'S256');
    // `new Response`, not Response.redirect: redirect responses have
    // immutable headers and the two Set-Cookie headers must be appended.
    const res = new Response(null, { status: 302, headers: { Location: auth.toString() } });
    res.headers.append('Set-Cookie', oauthCookie(OAUTH_STATE_COOKIE, state, OAUTH_STATE_TTL_SECONDS));
    res.headers.append('Set-Cookie', oauthCookie(OAUTH_VERIFIER_COOKIE, verifier, OAUTH_STATE_TTL_SECONDS));
    await audit(env.DB, null, 'oauth_state_created', 'OAuth state issued');
    return res;
  }),

  // Phase 6.0 — hardened OAuth callback (B1 fix). Validate BEFORE any
  // token exchange; fail closed at every step; clear both cookies on
  // every outcome (except the pre-validation config error, which keeps
  // the flow retryable). Never log the code, state, verifier or token.
  route('GET', '/api/oauth/google/callback', async (req, env) => {
    const url = new URL(req.url);
    const origin = url.origin;
    if (!allowedOAuthOrigin(origin, env.OAUTH_ALLOWED_ORIGINS)) {
      return err('redirect origin not allowed', 400);
    }
    const limit = oauthRateLimiter.check(clientIp(req));
    if (!limit.allowed) {
      return oauthRedirect(origin, 'oauth=error&reason=rate_limited');
    }
    const code = url.searchParams.get('code');
    const googleError = url.searchParams.get('error');
    if (googleError) {
      await audit(env.DB, null, 'oauth_callback_denied', 'Google denied the authorization');
      return oauthRedirect(origin, 'oauth=denied');
    }
    if (!code) {
      await audit(env.DB, null, 'oauth_callback_denied', 'Callback without a code');
      return oauthRedirect(origin, 'oauth=error&reason=missing_code');
    }
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      // Pre-validation: do NOT consume the state or clear the cookies,
      // so the operator can retry this same callback after fixing config.
      return Response.redirect(`${origin}/?oauth=error&reason=config`, 302);
    }
    const stateParam = url.searchParams.get('state');
    if (!stateParam) {
      await audit(env.DB, null, 'oauth_state_rejected', 'Callback without a state parameter');
      return oauthRedirect(origin, 'oauth=error&reason=missing_state');
    }
    const cookies = parseCookies(req.headers.get('Cookie'));
    const cookieState = cookies[OAUTH_STATE_COOKIE];
    if (!cookieState) {
      await audit(env.DB, null, 'oauth_state_rejected', 'Callback without a state cookie');
      return oauthRedirect(origin, 'oauth=error&reason=missing_state');
    }
    if (!statesMatch(stateParam, cookieState)) {
      await audit(env.DB, null, 'oauth_state_rejected', 'State parameter does not match the state cookie');
      return oauthRedirect(origin, 'oauth=error&reason=state_mismatch');
    }
    const stateHash = await sha256Hex(stateParam);
    const consume = await consumeOAuthState(env.DB, stateHash);
    if (!consume.consumed) {
      if (consume.reason === 'expired') {
        await audit(env.DB, null, 'oauth_state_expired', 'OAuth state expired');
        return oauthRedirect(origin, 'oauth=error&reason=expired');
      }
      if (consume.reason === 'replayed') {
        await audit(env.DB, null, 'oauth_state_replayed', 'OAuth state already consumed');
        return oauthRedirect(origin, 'oauth=error&reason=replayed');
      }
      await audit(env.DB, null, 'oauth_state_rejected', 'Unknown OAuth state');
      return oauthRedirect(origin, 'oauth=error&reason=unknown_state');
    }
    const verifier = cookies[OAUTH_VERIFIER_COOKIE];
    if (!verifier) {
      await audit(env.DB, null, 'oauth_state_rejected', 'Callback without a PKCE verifier cookie');
      return oauthRedirect(origin, 'oauth=error&reason=missing_verifier');
    }
    const redirectUri = `${origin}/api/oauth/google/callback`;
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) {
      await audit(env.DB, null, 'oauth_token_exchange_failed', `Token exchange failed (HTTP ${res.status})`);
      return oauthRedirect(origin, 'oauth=error&reason=exchange_failed');
    }
    const data = (await res.json()) as { refresh_token?: unknown; scope?: unknown };
    if (typeof data.scope === 'string') {
      const granted = new Set(data.scope.split(' ').filter(Boolean));
      const missingScope = OAUTH_SCOPES.find((s) => !granted.has(s));
      if (missingScope) {
        await audit(env.DB, null, 'oauth_token_exchange_failed', 'Google granted fewer scopes than requested');
        return oauthRedirect(origin, 'oauth=error&reason=scope_mismatch');
      }
    }
    if (typeof data.refresh_token === 'string' && data.refresh_token.length > 0) {
      // Refresh-token preservation: only overwrite when Google actually
      // returned a new one. An absent refresh token leaves the stored
      // token untouched (the old code already behaved this way).
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('google_refresh_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
        .bind(data.refresh_token)
        .run();
      await audit(env.DB, null, 'oauth_token_updated', 'Google refresh token stored');
      await audit(env.DB, null, 'oauth_connection_verified', 'Google connection verified');
    } else {
      await audit(env.DB, null, 'oauth_connection_verified', 'Google connection verified, existing refresh token preserved');
    }
    return oauthRedirect(origin, 'oauth=ok');
  }),

  // Phase 6.0 — OAuth connection status (new endpoint; none existed
  // before). Admin-gated. Reports existence only — never the token.
  route('GET', '/api/oauth/google/status', async (req, env) => {
    const gate = await adminGate(req, env, 'oauth:status');
    if ('res' in gate) return gate.res;
    const { connected } = await getGoogleConnectionStatus(env.DB);
    return json({
      ok: true,
      connected,
      provider: 'google',
      scopes: OAUTH_SCOPES,
      status: connected ? 'connected' : 'not_connected',
      admin_auth: 'token',
    });
  }),

  route('POST', '/api/tasks/:id/agent-run', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'agent-run');
    if ('res' in gate) return gate.res;
    if (await isAccountBlocked(env.DB)) return err('kill switch active (account)', 503);
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const body = await readJson(req);
    const force = body.force === true;
    const timezone = env.TIMEZONE || 'Asia/Makassar';

    let current = await agentStateOf(env.DB, id);
    if (!current) {
      current = normalizeState(task.status);
      if (task.status !== 'received') {
        await audit(env.DB, id, 'agent_state_reset', `legacy status ${task.status} -> RECEIVED`);
      }
    }
    if (isTerminal(current) && !force) {
      const stored = await getTask(env.DB, id);
      const classification = stored?.classification_json ? JSON.parse(stored.classification_json) : null;
      const extraction = stored?.extraction_json ? JSON.parse(stored.extraction_json) : null;
      const plan = stored?.plan_json ? JSON.parse(stored.plan_json) : null;
      const context = stored?.context_json ? JSON.parse(stored.context_json) : null;
      const transitions = await listTransitions(env.DB, id);
      return json({
        ok: true,
        deduplicated: true,
        status: current,
        source: (context as { source?: string } | null)?.source ?? 'fallback',
        classification,
        extraction,
        plan,
        context,
        transitions,
      });
    }
    if (force && isTerminal(current)) {
      current = 'RECEIVED';
      await audit(env.DB, id, 'agent_rerun', 'forced rerun from terminal state');
    }

    const transitions: Array<{ to_state: string }> = [];
    const step = async (from: string, to: 'CLASSIFYING' | 'EXTRACTING' | 'PLANNING' | 'READY' | 'NEEDS_CLARIFICATION' | 'FAILED', reason = '') => {
      const f = normalizeState(from);
      if (!canTransition(f, to)) throw new Error(`illegal transition ${f} -> ${to}`);
      await recordTransition(env.DB, id, f, to, reason);
      transitions.push({ to_state: to });
      await audit(env.DB, id, 'state_transition', `${f} -> ${to} ${reason}`);
      return to;
    };

    try {
      await step(current, 'CLASSIFYING');
      const cls = await classifyEmail(env, { subject: task.subject, sender: task.sender, body: task.body });
      await step('CLASSIFYING', 'EXTRACTING');
      const emailTs = new Date(task.created_at);
      const context = await buildContext(env.DB, task.sender, id, timezone, emailTs);
      const ext = await extractFacts(env, {
        subject: task.subject,
        sender: task.sender,
        body: task.body,
        emailTimestamp: emailTs,
        timezone,
        category: cls.classification.category,
      });
      // Phase 4: HIGH-severity injection content quarantines the task —
      // the plan becomes a clarification plan with a security flag and no
      // tools. Ingest is never blocked; the human reviews it manually.
      const contentAnalysis = analyzeContent(`${task.subject}\n${task.body}`);
      if (contentAnalysis.severity === 'high') {
        ext.extraction.needs_clarification = true;
        if (!ext.extraction.clarification_flags.includes('security_quarantine')) {
          ext.extraction.clarification_flags.push('security_quarantine');
        }
        await audit(env.DB, id, 'security_quarantine', `signals=${contentAnalysis.signals.map((s) => s.category).join(',')}`);
      }
      await step('EXTRACTING', 'PLANNING');
      const plan = buildStructuredPlan(cls.classification, ext.extraction);
      const source = cls.source === 'gemini' || ext.source === 'gemini' ? 'gemini' : 'fallback';
      const contextOut = { ...context, source };
      if (plan.clarification_needed) {
        await step('PLANNING', 'NEEDS_CLARIFICATION', ext.extraction.clarification_flags.join(','));
        // Phase 5.1: the persisted status MUST agree with the agent state.
        // The old code saved 'received' here, so the dashboard showed a
        // task with a finished pipeline as "received" — the reported
        // inconsistency. NEEDS_CLARIFICATION is a real persisted state.
        await saveAgentResult(env.DB, id, cls.classification, ext.extraction, plan, contextOut, 'needs_clarification');
        return json({
          ok: true,
          status: 'NEEDS_CLARIFICATION',
          source,
          classification: cls.classification,
          extraction: ext.extraction,
          plan,
          context: contextOut,
          transitions,
        });
      }
      await step('PLANNING', 'READY');
      await saveAgentResult(env.DB, id, cls.classification, ext.extraction, plan, contextOut, 'planned');
      return json({
        ok: true,
        status: 'READY',
        source,
        classification: cls.classification,
        extraction: ext.extraction,
        plan,
        context: contextOut,
        transitions,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'agent run failed';
      try {
        const cur = (await agentStateOf(env.DB, id)) ?? 'RECEIVED';
        if (canTransition(normalizeState(cur), 'FAILED')) {
          await recordTransition(env.DB, id, normalizeState(cur), 'FAILED', msg);
          // Phase 5.1: persist the failure too. The old code recorded the
          // FAILED transition but left tasks.status at its stale previous
          // value, so a failed run still displayed as "received"/"planned".
          const stored = await getTask(env.DB, id);
          if (stored && canSetTaskStatus(stored.status, 'failed')) {
            await updateTask(env.DB, id, { status: 'failed' });
          }
        }
      } catch {
        // best effort
      }
      await audit(env.DB, id, 'agent_failed', msg);
      return json({ ok: false, error: msg, status: 'FAILED' }, 500);
    }
  }),

  route('GET', '/api/tasks/:id/transitions', async (req, env, { id }) => {
    const gate = await adminGate(req, env, 'transitions:read');
    if ('res' in gate) return gate.res;
    const task = await getTask(env.DB, id);
    if (!task) return err('task not found', 404);
    const transitions = await listTransitions(env.DB, id);
    return json({ ok: true, transitions });
  }),
];

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === '/' || path === '/index.html') {
      if (env.ASSETS) {
        try {
          const res = await env.ASSETS.fetch(new Request(url.toString(), req));
          if (res.status === 200) return res;
        } catch {
          // fall through to embedded copy
        }
      }
      return new Response(DASHBOARD_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    for (const match of routes) {
      const handler = match(req.method, path);
      if (handler) {
        try {
          return await handler(req, env, {});
        } catch (e) {
          // Never leak internals: the handler already returns intentional
          // error messages itself; an unexpected throw becomes a generic
          // 500. The detail goes to the Worker log (operator-only).
          console.error('unhandled worker error:', e instanceof Error ? e.message : 'unknown');
          return err('internal error', 500);
        }
      }
    }
    return err('not found', 404);
  },
};
