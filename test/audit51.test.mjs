// Phase 5.1 audit & operational-consistency tests (14 cases).
// Same in-memory fake D1 design as the Phase 3/4 tests, extended with all
// Phase 4 tables. Every test below reproduces a finding from the audit
// against real code paths — no test passes by construction alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker from '../src/index.ts';
import { executeApprovedPlan, executeActions } from '../src/lib/exec/manager.ts';
import { buildSandboxAdapters } from '../src/lib/exec/adapters.ts';
import { setKillSwitch } from '../src/lib/safety.ts';
import { canSetTaskStatus, effectiveStatusOf } from '../src/lib/agent/stateMachine.ts';
import { verifyAuditChain } from '../src/lib/security/audit-chain.ts';
import { authFailureSampler } from '../src/lib/security/ratelimit.ts';
import { collectMetrics } from '../src/lib/security/monitor.ts';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf-8');

// ---- Generic fake D1 (copied from test/security.test.mjs) -------------------
const AUTO_ID = new Set(['audit_log', 'task_transitions', 'approvals', 'tool_executions', 'verification_results', 'execution_errors', 'security_events', 'recovery_records']);

class FakeD1 {
  constructor() {
    this.settings = new Map([['kill_switch', '0']]);
    this.tables = {
      tasks: [],
      task_transitions: [],
      audit_log: [],
      approvals: [],
      tool_executions: [],
      idempotency_records: [],
      verification_results: [],
      execution_errors: [],
      sandbox_calendar_events: [
        { id: 'sample-event-1', task_id: null, title: 'Team standup', description: 'Daily standup', start_datetime: '2026-11-29T09:00:00', end_datetime: '2026-11-29T09:30:00', timezone: 'Asia/Makassar', attendees_json: '[]', external_event_id: null, idempotency_key: 'seed-sample-event-1', created_at: '2026-11-28T02:00:00.000Z', updated_at: '2026-11-28T02:00:00.000Z' },
        { id: 'sample-event-2', task_id: null, title: 'Lunch with client', description: 'Quarterly catch-up', start_datetime: '2026-11-29T12:00:00', end_datetime: '2026-11-29T13:00:00', timezone: 'Asia/Makassar', attendees_json: '[]', external_event_id: null, idempotency_key: 'seed-sample-event-2', created_at: '2026-11-28T02:00:00.000Z', updated_at: '2026-11-28T02:00:00.000Z' },
      ],
      sandbox_email_drafts: [],
      approval_requests: [],
      security_events: [],
      kill_switch_state: [],
      recovery_records: [],
      agent_health: [],
      sandbox_emails: [
        { id: 'sample-email-1', subject: 'Meeting: Design review', sender: 'lia@example.com', body: 'Hi, can we meet tomorrow 10:00-11:00 to review the new design?', received_at: '2026-11-28T02:00:00.000Z' },
        { id: 'sample-email-2', subject: 'Report deadline Friday', sender: 'boss@example.com', body: 'Please submit the final report by Friday 5pm.', received_at: '2026-11-28T02:00:00.000Z' },
      ],
    };
    this.seq = 1;
  }
  _table(sql) {
    const m = sql.match(/FROM\s+(\w+)/i) || sql.match(/INTO\s+(\w+)/i) || sql.match(/UPDATE\s+(\w+)/i);
    return m ? m[1] : null;
  }
  _where(sql, params) {
    const m = sql.match(/WHERE\s+(.+?)(?:\s+ORDER BY|\s+LIMIT|$)/is);
    if (!m) return () => true;
    const clauses = m[1].split(/\s+AND\s+/i);
    let pi = 0;
    const preds = clauses.map((c) => {
      const mm = c.trim().match(/(\w+)\s*(=|!=)\s*\?/);
      if (!mm) return () => true;
      const [, col, op] = mm;
      const val = params[pi++];
      return (row) => (op === '=' ? row[col] === val : row[col] !== val);
    });
    return (row) => preds.every((p) => p(row));
  }
  _orderLimit(sql, rows, params) {
    let out = [...rows];
    const om = sql.match(/ORDER BY\s+(.+?)(?:\s+LIMIT|$)/is);
    if (om) {
      const keys = om[1].split(',').map((s) => {
        const [col, dir] = s.trim().split(/\s+/);
        return { col, desc: (dir || 'ASC').toUpperCase() === 'DESC' };
      });
      out.sort((a, b) => {
        for (const { col, desc } of keys) {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av < bv) return desc ? 1 : -1;
          if (av > bv) return desc ? -1 : 1;
        }
        return 0;
      });
    }
    const lm = sql.match(/LIMIT\s+(\?|\d+)/i);
    if (lm) {
      const n = lm[1] === '?' ? params[params.length - 1] : Number(lm[1]);
      out = out.slice(0, n);
    }
    return out;
  }
  prepare(sql) {
    const db = this;
    return {
      bind(...p) {
        const first = async () => {
          if (/FROM settings/i.test(sql)) {
            const v = db.settings.get(p[0]);
            return v === undefined ? null : { value: v };
          }
          const table = db._table(sql);
          if (!table || !db.tables[table]) return null;
          const rows = db._orderLimit(sql, db.tables[table].filter(db._where(sql, p)), p);
          return rows[0] ?? null;
        };
        const all = async () => {
          if (/FROM settings/i.test(sql)) return { results: [] };
          const table = db._table(sql);
          if (!table || !db.tables[table]) return { results: [] };
          return { results: db._orderLimit(sql, db.tables[table].filter(db._where(sql, p)), p) };
        };
        const run = async () => {
          if (/INSERT INTO settings/i.test(sql)) {
            const litKey = sql.match(/VALUES\s*\(\s*'([^']+)'\s*,/i);
            if (litKey) db.settings.set(litKey[1], p[0]);
            else db.settings.set(p[0], p[1]);
            return { meta: { changes: 1 } };
          }
          const up = sql.match(/^\s*UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/is);
          if (up) {
            const [, table, setPart, wherePart] = up;
            const setCols = [...setPart.matchAll(/(\w+)\s*=\s*\?/g)].map((m) => m[1]);
            const wm = wherePart.trim().match(/(\w+)\s*=\s*\?/);
            const whereVal = p[setCols.length];
            let changes = 0;
            for (const row of db.tables[table] ?? []) {
              if (wm && row[wm[1]] === whereVal) {
                setCols.forEach((c, i) => { row[c] = p[i]; });
                changes++;
              }
            }
            return { meta: { changes } };
          }
          const del = sql.match(/^\s*DELETE\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/is);
          if (del) {
            const [, table, wherePart] = del;
            const wm = wherePart.trim().match(/(\w+)\s*=\s*\?/);
            const before = (db.tables[table] ?? []).length;
            if (wm) db.tables[table] = (db.tables[table] ?? []).filter((r) => r[wm[1]] !== p[0]);
            return { meta: { changes: before - (db.tables[table] ?? []).length } };
          }
          const ins = sql.match(/INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
          if (ins) {
            const [, table, colsRaw] = ins;
            const cols = colsRaw.split(',').map((c) => c.trim());
            const row = {};
            cols.forEach((c, i) => { row[c] = p[i]; });
            const conflict = sql.match(/ON CONFLICT\((\w+)\) DO NOTHING/i);
            if (conflict) {
              const col = conflict[1];
              const idx = cols.indexOf(col);
              const exists = (db.tables[table] ?? []).some((r) => r[col] === p[idx]);
              if (exists) return { meta: { changes: 0 } };
            }
            if (AUTO_ID.has(table) && row.id === undefined) row.id = db.seq++;
            (db.tables[table] ?? []).push(row);
            return { meta: { changes: 1, last_row_id: row.id ?? 0 } };
          }
          throw new Error('FakeD1: unhandled SQL: ' + sql);
        };
        return { first, all, run };
      },
    };
  }
}

// ---- Helpers ----------------------------------------------------------------
function makeEnv(mode = 'sandbox', extra = {}) {
  // Phase 5.3, B2: reset the module-level auth-failure sampler per test
  // (fresh state, like the fresh FakeD1) so a refused call asserted as
  // logged cannot be suppressed by earlier tests exhausting its bucket.
  authFailureSampler.reset();
  return { DB: new FakeD1(), TIMEZONE: 'Asia/Makassar', EXECUTION_MODE: mode, ADMIN_TOKEN: 'test-admin-token', ...extra };
}

async function call(env, method, path, body, headers = {}) {
  const hasAuth = headers.Authorization || headers['X-Admin-Token'];
  const auth = hasAuth ? {} : (env.ADMIN_TOKEN ? { Authorization: `Bearer ${env.ADMIN_TOKEN}` } : {});
  const res = await worker.fetch(
    new Request(`https://test.invalid${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...auth, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

// Explicit unauthenticated call (Phase 5.2 fail-closed tests).
async function callNoAuth(env, method, path, body, headers = {}) {
  const res = await worker.fetch(
    new Request(`https://test.invalid${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

const MEET_BODY = 'Hi, can we meet tomorrow 10:00-11:00 to sync on the project? Please confirm.';

async function fullFlow(env, key, subject, from, body) {
  const ing = await call(env, 'POST', '/api/ingest', { idempotency_key: key, subject, from, body });
  assert.equal(ing.status, 201, JSON.stringify(ing.data));
  const id = ing.data.task.id;
  const run = await call(env, 'POST', `/api/tasks/${id}/agent-run`, {});
  return { id, run };
}

async function plannedTask(env, key = 'a51-planned') {
  const { id, run } = await fullFlow(env, key, 'Meeting: Project sync', 'lia@example.com', MEET_BODY);
  assert.equal(run.data.status, 'READY', JSON.stringify(run.data));
  return id;
}

async function approve(env, id, headers = {}) {
  const appr = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' }, headers);
  assert.equal(appr.status, 200, JSON.stringify(appr.data));
  return appr.data.approval;
}

async function taskRow(env, id) {
  return env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first();
}

// 1. Missing admin credentials rejected -------------------------------------------
// Phase 5.2: fail closed. Without ADMIN_TOKEN configured, every admin
// operation is refused in BOTH modes — sandbox no longer allows flagged
// unauthenticated access.
test('1. missing admin credentials rejected: without a token every admin operation is refused, in any mode', async () => {
  for (const mode of ['sandbox', 'live']) {
    const env = makeEnv(mode);
    delete env.ADMIN_TOKEN;
    const ks = await callNoAuth(env, 'POST', '/api/admin/kill-switch', { enabled: true });
    assert.equal(ks.status, 401, JSON.stringify(ks.data));
    assert.match(ks.data.error, /not configured/);
    const metrics = await callNoAuth(env, 'GET', '/api/metrics');
    assert.equal(metrics.status, 401, `${mode} metrics without token`);
  }
  // With a token the same operations work.
  const env = makeEnv('sandbox');
  const id = await plannedTask(env, 'a51-1-ok');
  const appr = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' });
  assert.equal(appr.status, 200, JSON.stringify(appr.data));
});

// 2. Invalid admin credentials rejected ----------------------------------------
test('2. invalid admin credentials rejected: wrong token is 401 in any mode', async () => {
  for (const mode of ['sandbox', 'live']) {
    const env = makeEnv(mode, { ADMIN_TOKEN: 'correct-token' });
    const wrongBearer = await call(env, 'POST', '/api/admin/kill-switch', { enabled: true }, { Authorization: 'Bearer wrong' });
    assert.equal(wrongBearer.status, 401, `${mode} wrong bearer`);
    const wrongHeader = await call(env, 'POST', '/api/admin/kill-switch', { enabled: true }, { 'X-Admin-Token': 'wrong' });
    assert.equal(wrongHeader.status, 401, `${mode} wrong x-token`);
    const missing = await callNoAuth(env, 'POST', '/api/admin/kill-switch', { enabled: true });
    assert.equal(missing.status, 401, `${mode} missing token`);
    const ok = await call(env, 'POST', '/api/admin/kill-switch', { enabled: false }, { Authorization: 'Bearer correct-token' });
    assert.equal(ok.status, 200, `${mode} correct token works`);
    assert.equal(ok.data.admin_auth, 'token');
  }
});

// 3. Protected kill switch operation --------------------------------------------
// Phase 5.2: without a token the mutation is refused (401) and the refusal
// is logged as a security event; with a token it works and persists.
test('3. protected kill switch operation: without a token the mutation is refused and logged', async () => {
  const env = makeEnv('sandbox');
  delete env.ADMIN_TOKEN;
  const refused = await callNoAuth(env, 'POST', '/api/admin/kill-switch', { enabled: true });
  assert.equal(refused.status, 401, JSON.stringify(refused.data));
  assert.match(refused.data.error, /not configured/);
  // The refusal is logged as a security event (real backend state).
  env.ADMIN_TOKEN = 'test-admin-token';
  const events = await call(env, 'GET', '/api/security/events');
  assert.ok(
    events.data.events.some((e) => e.event_type === 'admin_unprotected'),
    'a refused admin call must be logged as a security event',
  );
  // With the token the mutation works and the state persists.
  const ok = await call(env, 'POST', '/api/admin/kill-switch', { enabled: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.admin_auth, 'token');
  const state = await call(env, 'GET', '/api/admin/kill-switch');
  assert.equal(state.data.execution, true, 'the state change itself still persisted');
  assert.equal(state.data.admin_auth, 'token_configured');
  assert.equal(state.data.scopes.execution.enabled, true);
  assert.ok(state.data.scopes.execution.updated_at, 'last change timestamp present');
});

// 4. Protected approval operation ------------------------------------------------
test('4. protected approval operation: approve/reject need the token when configured', async () => {
  const env = makeEnv('sandbox', { ADMIN_TOKEN: 'tok-123' });
  const id = await plannedTask(env, 'a51-4');
  const noAuth = await callNoAuth(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' });
  assert.equal(noAuth.status, 401, JSON.stringify(noAuth.data));
  const wrong = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' }, { Authorization: 'Bearer nope' });
  assert.equal(wrong.status, 401);
  const ok = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' }, { Authorization: 'Bearer tok-123' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.admin_auth, 'token');
  // Reject is gated the same way.
  const id2 = await plannedTask(env, 'a51-4b');
  const noAuthReject = await callNoAuth(env, 'POST', `/api/tasks/${id2}/reject`, { rejected_by: 'test' });
  assert.equal(noAuthReject.status, 401);
  // Sandbox without a token is refused, not flagged-and-allowed (Phase 5.2).
  const env2 = makeEnv('sandbox');
  const id3 = await plannedTask(env2, 'a51-4c');
  delete env2.ADMIN_TOKEN;
  const refused = await callNoAuth(env2, 'POST', `/api/tasks/${id3}/approve`, { approved_by: 'test' });
  assert.equal(refused.status, 401, JSON.stringify(refused.data));
  assert.match(refused.data.error, /not configured/);
});

// 5. Correct task state after clarification --------------------------------------
test('5. correct task state after clarification: persisted status is needs_clarification, not received', async () => {
  const env = makeEnv();
  const { id, run } = await fullFlow(env, 'a51-5', 'Follow up soon', 'lia@example.com', "Let's catch up sometime, no rush.");
  assert.equal(run.data.status, 'NEEDS_CLARIFICATION', JSON.stringify(run.data));
  const row = await taskRow(env, id);
  assert.equal(row.status, 'needs_clarification', 'persisted status must agree with the agent state');
  const viaApi = await call(env, 'GET', `/api/tasks/${id}`);
  assert.equal(viaApi.data.task.status, 'needs_clarification');
  const transitions = await call(env, 'GET', `/api/tasks/${id}/transitions`);
  assert.ok(transitions.data.transitions.some((t) => t.to_state === 'NEEDS_CLARIFICATION'));
  // The old bug: status stayed 'received' while the pipeline showed done.
  assert.notEqual(row.status, 'received');
});

// 6. Correct task state after policy denial ---------------------------------------
test('6. correct task state after policy denial: kill switch at execution time persists policy_denied', async () => {
  const env = makeEnv();
  const id = await plannedTask(env, 'a51-6a');
  await approve(env, id);
  // (a) Kill switch on at entry: the manager refuses and persists the
  // policy denial instead of a generic failure.
  await setKillSwitch(env.DB, true);
  const task = await taskRow(env, id);
  const reportA = await executeApprovedPlan(env, task, {
    kind: 'structured',
    plan: { summary: 'x', required_tools: ['calendar.create_event'], clarification_needed: false, clarification_questions: [] },
    extraction: { date: '2026-11-29', time: '10:00', duration_minutes: 60, summary: 'Project sync' },
  });
  assert.equal(reportA.overall, 'failed');
  assert.equal((await taskRow(env, id)).status, 'policy_denied', 'entry-blocked execution is a policy denial');
  await setKillSwitch(env.DB, false);

  // (b) Divergent state (kill_switch_state says enabled, legacy settings
  // key says off): the per-step policy gate still wins and the failure is
  // recorded as a policy denial, not a generic failure.
  const id2 = await plannedTask(env, 'a51-6b');
  await approve(env, id2);
  const t = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO kill_switch_state (scope, enabled, actor, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind('execution', 1, 'test', 'divergent-state test', t, t).run();
  const task2 = await taskRow(env, id2);
  const reportB = await executeApprovedPlan(env, task2, {
    kind: 'structured',
    plan: { summary: 'x', required_tools: ['calendar.create_event'], clarification_needed: false, clarification_questions: [] },
    extraction: { date: '2026-11-29', time: '10:00', duration_minutes: 60, summary: 'Project sync' },
  });
  assert.equal(reportB.overall, 'failed');
  assert.equal(reportB.steps[0].status, 'blocked');
  assert.match(reportB.steps[0].error, /kill switch/);
  assert.equal((await taskRow(env, id2)).status, 'policy_denied', 'manager-level policy denial persists policy_denied');
});

// 7. Correct task state after approval requirement ---------------------------------
test('7. correct task state after approval requirement: planned + write tools derives needs_approval', async () => {
  // Pure derivation (mirror of the server helper).
  assert.equal(effectiveStatusOf({ status: 'planned', plan_json: JSON.stringify({ required_tools: ['calendar.create_event'] }) }), 'needs_approval');
  assert.equal(effectiveStatusOf({ status: 'planned', plan_json: JSON.stringify({ required_tools: ['detect_conflicts'] }) }), 'planned', 'read-only plan needs no approval');
  assert.equal(effectiveStatusOf({ status: 'awaiting_approval', plan_json: null }), 'approved', 'awaiting_approval means already approved');
  assert.equal(effectiveStatusOf({ status: 'verified', plan_json: null }), 'verified');
  // Transition validation: illegal transitions are rejected.
  assert.equal(canSetTaskStatus('received', 'verified'), false, 'a task cannot jump to verified');
  assert.equal(canSetTaskStatus('verified', 'executed'), false, 'verified is terminal for execution');
  assert.equal(canSetTaskStatus('awaiting_approval', 'policy_denied'), true);
  assert.equal(canSetTaskStatus('needs_clarification', 'planned'), true, 're-run after clarification is legal');
  assert.equal(canSetTaskStatus('planned', 'planned'), true, 'self-transition is legal');
  // Integration: a planned task served by the API carries both statuses.
  const env = makeEnv();
  const id = await plannedTask(env, 'a51-7');
  const viaApi = await call(env, 'GET', `/api/tasks/${id}`);
  assert.equal(viaApi.data.task.status, 'planned');
  assert.equal(viaApi.data.task.effective_status, 'needs_approval', 'the API must expose the derived state');
});

// 8. No completion before verification ----------------------------------------------
test('8. no completion before verification: a write whose read-back differs is never reported verified', async () => {
  const env = makeEnv();
  const id = await plannedTask(env, 'a51-8');
  await approve(env, id);
  const base = buildSandboxAdapters(env.DB);
  const tampered = {
    ...base,
    calendar: {
      ...base.calendar,
      // The event is created correctly, but every read-back returns a
      // different title, so independent verification must FAIL.
      getEvent: async (eventId) => {
        const ev = await base.calendar.getEvent(eventId);
        return ev ? { ...ev, title: 'TAMPERED TITLE' } : null;
      },
    },
  };
  const task = await taskRow(env, id);
  const report = await executeApprovedPlan(env, task, {
    kind: 'structured',
    plan: { summary: 'x', required_tools: ['calendar.create_event', 'gmail.create_draft'], clarification_needed: false, clarification_questions: [] },
    extraction: { date: '2026-11-29', time: '10:00', duration_minutes: 60, summary: 'Project sync' },
  }, { adapters: tampered, backoffBaseMs: 0 });
  assert.notEqual(report.overall, 'completed', 'a failed read-back cannot complete');
  assert.equal(report.overall, 'partial');
  assert.equal((await taskRow(env, id)).status, 'executed', 'executed, NOT verified');
  const verify = await call(env, 'POST', `/api/tasks/${id}/verify`, {});
  assert.equal(verify.data.verified, false, JSON.stringify(verify.data));
});

// 9. Task and action metrics use separate queries --------------------------------------
test('9. task and action metrics use separate queries and denominators', async () => {
  const env = makeEnv();
  // Two tasks; one of them executes 3 tool calls.
  await fullFlow(env, 'a51-9a', 'Meeting: Project sync', 'lia@example.com', MEET_BODY);
  const id2 = await plannedTask(env, 'a51-9b');
  await approve(env, id2);
  const exec = await call(env, 'POST', `/api/tasks/${id2}/execute`, {});
  assert.equal(exec.status, 200, JSON.stringify(exec.data));
  const metrics = await collectMetrics(env.DB);
  const taskRows = await env.DB.prepare('SELECT status FROM tasks').bind().all();
  const execRows = await env.DB.prepare('SELECT status FROM tool_executions').bind().all();
  assert.equal(metrics.tasks.total, taskRows.results.length, 'task total comes from the tasks table');
  assert.equal(metrics.actions.total, execRows.results.length, 'action total comes from the tool_executions table');
  assert.notEqual(metrics.tasks.total, metrics.actions.total, 'different entities, different totals');
  const taskSum = Object.values(metrics.tasks.by_status).reduce((a, b) => a + b, 0);
  const actionSum = Object.values(metrics.actions.by_status).reduce((a, b) => a + b, 0);
  assert.equal(taskSum, metrics.tasks.total, 'by_status must sum to the task total');
  assert.equal(actionSum, metrics.actions.total, 'by_status must sum to the action total');
  const viaApi = await call(env, 'GET', '/api/metrics');
  assert.equal(viaApi.data.metrics.tasks.total, metrics.tasks.total);
  assert.equal(viaApi.data.metrics.actions.total, metrics.actions.total);
});

// 10. Legacy audit records are not counted as verified ----------------------------------
test('10. legacy audit records are not counted as verified', async () => {
  const env = makeEnv();
  await fullFlow(env, 'a51-10', 'Meeting: Project sync', 'lia@example.com', MEET_BODY);
  // A pre-chain row: NULL seq, exactly like the 52 legacy rows in prod.
  await env.DB.prepare(
    'INSERT INTO audit_log (task_id, action, detail, created_at) VALUES (?, ?, ?, ?)',
  ).bind(null, 'legacy_event', 'written before the hash chain', new Date().toISOString()).run();
  const v = await verifyAuditChain(env.DB);
  assert.equal(v.verified, true, 'the chained scope itself is intact');
  assert.equal(v.status, 'verified_with_legacy', 'legacy rows change the status, not the chain result');
  assert.equal(v.legacy_count, 1);
  assert.ok(v.checked > 0, 'chained rows are checked');
  const rows = await env.DB.prepare('SELECT * FROM audit_log').bind().all();
  assert.equal(v.checked, rows.results.filter((r) => r.seq !== null && r.seq !== undefined).length, 'checked counts chained rows only');
  const viaApi = await call(env, 'GET', '/api/audit/verify');
  assert.equal(viaApi.data.status, 'verified_with_legacy');
  assert.equal(viaApi.data.legacy_count, 1);
});

// 11. Audit integrity failure is visible --------------------------------------------------
test('11. audit integrity failure is visible: tampering surfaces as INTEGRITY FAILURE', async () => {
  const env = makeEnv();
  await fullFlow(env, 'a51-11', 'Meeting: Project sync', 'lia@example.com', MEET_BODY);
  const rows = await env.DB.prepare('SELECT * FROM audit_log ORDER BY id ASC').bind().all();
  const target = rows.results[1] ?? rows.results[0];
  await env.DB.prepare('UPDATE audit_log SET detail = ? WHERE id = ?').bind('tampered', target.id).run();
  const v = await verifyAuditChain(env.DB);
  assert.equal(v.verified, false);
  assert.equal(v.status, 'integrity_failure');
  assert.ok(v.issues.some((i) => i.includes('hash_mismatch')));
  const viaApi = await call(env, 'GET', '/api/audit/verify');
  assert.equal(viaApi.data.status, 'integrity_failure');
  // The dashboard renders this status distinctly (never silently green).
  assert.ok(html.includes('INTEGRITY FAILURE'), 'dashboard must render the integrity-failure status');
  assert.ok(html.includes('TERVERIFIKASI + LEGACY'), 'dashboard must render the legacy status');
});

// 12. Kill switch state matches persisted backend state ------------------------------------
test('12. kill switch state matches persisted backend state, with last-change metadata', async () => {
  const env = makeEnv('sandbox', { ADMIN_TOKEN: 'tok-123' });
  const auth = { Authorization: 'Bearer tok-123' };
  const on = await call(env, 'POST', '/api/admin/kill-switch', { enabled: true, scope: 'execution', actor: 'tester' }, auth);
  assert.equal(on.status, 200, JSON.stringify(on.data));
  const state = await call(env, 'GET', '/api/admin/kill-switch');
  assert.equal(state.data.execution, true);
  assert.equal(state.data.scopes.execution.enabled, true);
  assert.equal(state.data.scopes.execution.actor, 'tester');
  assert.ok(state.data.scopes.execution.updated_at, 'last-change timestamp is exposed');
  assert.equal(state.data.mode, 'sandbox');
  assert.equal(state.data.admin_auth, 'token_configured');
  const off = await call(env, 'POST', '/api/admin/kill-switch', { enabled: false, scope: 'execution', actor: 'tester' }, auth);
  assert.equal(off.status, 200);
  const state2 = await call(env, 'GET', '/api/admin/kill-switch');
  assert.equal(state2.data.execution, false);
  assert.equal(state2.data.scopes.execution.enabled, false);
  // The dashboard states the meaning, not just "MATI".
  assert.ok(html.includes('Kill switch: NONAKTIF') || html.includes('NONAKTIF'), 'dashboard must say NONAKTIF, not MATI');
  assert.ok(!html.includes('Kill switch: MATI'), 'the ambiguous MATI label must be gone');
});

// 13. Dashboard handles missing data safely ---------------------------------------------------
test('13. dashboard handles missing data safely: empty backend renders without errors', async () => {
  const env = makeEnv();
  const homeRes = await worker.fetch(new Request('https://test.invalid/', { method: 'GET' }), env);
  assert.equal(homeRes.status, 200);
  const homeText = await homeRes.text();
  assert.ok(homeText.includes('InboxPilot'));
  const metrics = await call(env, 'GET', '/api/metrics');
  assert.equal(metrics.status, 200);
  assert.equal(metrics.data.metrics.tasks.total, 0);
  assert.equal(metrics.data.metrics.actions.total, 0);
  assert.deepEqual(metrics.data.metrics.tasks.by_status, {});
  const tasks = await call(env, 'GET', '/api/tasks');
  assert.deepEqual(tasks.data.tasks, []);
  const verify = await call(env, 'GET', '/api/audit/verify');
  assert.equal(verify.data.status, 'verified');
  assert.equal(verify.data.checked, 0);
  assert.equal(verify.data.legacy_count, 0);
  const ks = await call(env, 'GET', '/api/admin/kill-switch');
  assert.equal(ks.data.execution, false);
  assert.equal(ks.data.scopes.execution.updated_at, null, 'never-changed scope reports null, not a fake timestamp');
  // Empty states exist in the dashboard markup.
  assert.ok(html.includes('emptyBlock('), 'empty states must be present');
  assert.ok(html.includes('Belum ada task'), 'empty task state must be present');
});
