// Phase 3 execution-engine tests (14 cases + full-flow integration).
// Generic in-memory fake D1 that understands the SQL the worker and the
// execution manager issue (INSERT/SELECT/UPDATE/DELETE + ON CONFLICT).
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import {
  getToolDefinition,
  isRegisteredTool,
  listToolDefinitions,
  resolveToolName,
} from '../src/lib/exec/registry.ts';
import {
  buildLiveAdapters,
  buildSandboxAdapters,
  getExecutionMode,
} from '../src/lib/exec/adapters.ts';
import {
  executeActions,
  executeApprovedPlan,
  materializeStructuredPlan,
} from '../src/lib/exec/manager.ts';
import { verifyCalendarEvent, verifyEmailDraft } from '../src/lib/exec/verifier.ts';
import { deriveIdempotencyKey } from '../src/lib/exec/idempotency.ts';

// ---- Generic fake D1 --------------------------------------------------------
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
      // Phase 4 tables.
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
    let m = sql.match(/FROM\s+(\w+)/i) || sql.match(/INTO\s+(\w+)/i) || sql.match(/UPDATE\s+(\w+)/i);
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
            // Two forms exist: VALUES ('literal-key', ?) with one bound
            // param (setKillSwitch, OAuth) and VALUES (?, ?) with two.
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

// Phase 5.2: tests authenticate by default (the operator token).
function makeEnv(mode = 'sandbox') {
  return { DB: new FakeD1(), TIMEZONE: 'Asia/Makassar', EXECUTION_MODE: mode, ADMIN_TOKEN: 'test-admin-token' };
}

async function call(env, method, path, body) {
  const res = await worker.fetch(
    new Request(`https://test.invalid${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(env.ADMIN_TOKEN ? { Authorization: `Bearer ${env.ADMIN_TOKEN}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, data: await res.json() };
}

const MEET_ARGS = {
  title: 'Project sync',
  description: 'sync on the project',
  start_datetime: '2026-11-29T10:00',
  end_datetime: '2026-11-29T11:00',
  timezone: 'Asia/Makassar',
  attendees: ['lia@example.com'],
};

const DRAFT_ARGS = {
  recipient: 'lia@example.com',
  subject: 'Re: Meeting: Project sync',
  body: 'Confirming our meeting tomorrow 10:00.',
};

// 1. Successful calendar creation ---------------------------------------------
test('1. sandbox calendar creation succeeds and verifies VERIFIED', async () => {
  const env = makeEnv();
  const report = await executeActions(env, 't1', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  assert.equal(report.overall, 'completed');
  assert.equal(report.verified, true);
  assert.equal(report.steps[0].status, 'ok');
  assert.equal(report.steps[0].verification, 'VERIFIED');
  assert.ok(report.steps[0].result_reference);
  const rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE id = ?').bind(report.steps[0].result_reference).all();
  assert.equal(rows.results.length, 1);
  const execs = await env.DB.prepare('SELECT * FROM tool_executions WHERE task_id = ?').bind('t1').all();
  assert.equal(execs.results.length, 1);
  assert.equal(execs.results[0].status, 'ok');
});

// 2. Calendar conflict ---------------------------------------------------------
test('2. overlapping event creation is blocked as a conflict', async () => {
  const env = makeEnv();
  const first = await executeActions(env, 't2', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  assert.equal(first.overall, 'completed');
  const clash = await executeActions(env, 't2', [{
    tool: 'create_calendar_event',
    args: { ...MEET_ARGS, title: 'Overlap!', start_datetime: '2026-11-29T10:30', end_datetime: '2026-11-29T11:30' },
  }]);
  assert.equal(clash.steps[0].status, 'blocked');
  assert.match(clash.steps[0].error || '', /Overlaps/);
  const rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Overlap!').all();
  assert.equal(rows.results.length, 0);
  // ...and detect_conflicts reports the overlap.
  const check = await executeActions(env, 't2', [{
    tool: 'detect_conflicts',
    args: { start_datetime: '2026-11-29T10:30', end_datetime: '2026-11-29T11:30', timezone: 'Asia/Makassar' },
  }]);
  assert.equal(check.steps[0].status, 'ok');
});

// 3. Duplicate event prevention ------------------------------------------------
test('3. same action twice creates one event (derived + explicit key)', async () => {
  const env = makeEnv();
  const a = await executeActions(env, 't3', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  const b = await executeActions(env, 't3', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  assert.equal(b.steps[0].status, 'duplicate');
  assert.equal(b.steps[0].verification, 'VERIFIED');
  let rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Project sync').all();
  assert.equal(rows.results.length, 1);
  assert.equal(a.steps[0].result_reference, b.steps[0].result_reference);

  const env2 = makeEnv();
  const keyed = { ...MEET_ARGS, idempotency_key: 'user-key-123' };
  await executeActions(env2, 't3b', [{ tool: 'create_calendar_event', args: keyed }]);
  const dup = await executeActions(env2, 't3b', [{ tool: 'create_calendar_event', args: { ...keyed, title: 'Different title' } }]);
  assert.equal(dup.steps[0].status, 'duplicate');
  rows = await env2.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE idempotency_key = ?').bind('user-key-123').all();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0].title, 'Project sync');
});

// 4. Invalid date ---------------------------------------------------------------
test('4. invalid date is rejected by registry validation', async () => {
  const env = makeEnv();
  const report = await executeActions(env, 't4', [{
    tool: 'create_calendar_event',
    args: { ...MEET_ARGS, start_datetime: '2026-13-45T10:00', end_datetime: '2026-13-45T11:00' },
  }]);
  assert.equal(report.steps[0].status, 'blocked');
  assert.match(report.steps[0].error || '', /invalid args/);
  const rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Project sync').all();
  assert.equal(rows.results.length, 0);
});

// 5. Invalid duration ------------------------------------------------------------
test('5. end before start and >24h durations are rejected', async () => {
  const env = makeEnv();
  const backwards = await executeActions(env, 't5', [{
    tool: 'create_calendar_event',
    args: { ...MEET_ARGS, start_datetime: '2026-11-29T11:00', end_datetime: '2026-11-29T10:00' },
  }]);
  assert.equal(backwards.steps[0].status, 'blocked');
  const tooLong = await executeActions(env, 't5', [{
    tool: 'create_calendar_event',
    args: { ...MEET_ARGS, start_datetime: '2026-11-29T10:00', end_datetime: '2026-11-30T11:00' },
  }]);
  assert.equal(tooLong.steps[0].status, 'blocked');
  assert.match(tooLong.steps[0].error || '', /invalid duration/);
});

// 6. Successful email draft creation ---------------------------------------------
test('6. sandbox email draft creation succeeds and verifies', async () => {
  const env = makeEnv();
  const report = await executeActions(env, 't6', [{ tool: 'create_email_draft', args: DRAFT_ARGS }]);
  assert.equal(report.overall, 'completed');
  assert.equal(report.steps[0].status, 'ok');
  assert.equal(report.steps[0].verification, 'VERIFIED');
  const rows = await env.DB.prepare('SELECT * FROM sandbox_email_drafts WHERE id = ?').bind(report.steps[0].result_reference).all();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0].recipient, 'lia@example.com');
});

// 7. Email draft verification ------------------------------------------------------
test('7. draft verification passes on match and fails on tampered content', async () => {
  const env = makeEnv();
  const adapters = buildSandboxAdapters(env.DB);
  const { draft } = await adapters.gmail.createDraft(DRAFT_ARGS, 't7');
  const ok = await verifyEmailDraft(env.DB, adapters, 't7', 'create_email_draft', draft.id, {
    recipient: DRAFT_ARGS.recipient, subject: DRAFT_ARGS.subject, body: DRAFT_ARGS.body,
  });
  assert.equal(ok.status, 'VERIFIED');
  const bad = await verifyEmailDraft(env.DB, adapters, 't7', 'create_email_draft', draft.id, {
    recipient: DRAFT_ARGS.recipient, subject: 'Wrong subject', body: DRAFT_ARGS.body,
  });
  assert.equal(bad.status, 'FAILED');
});

// 8. Calendar verification failure ---------------------------------------------------
test('8. verification fails when the event disappears or differs', async () => {
  const env = makeEnv();
  const adapters = buildSandboxAdapters(env.DB);
  const { event } = await adapters.calendar.createEvent(MEET_ARGS, 't8');
  const expected = { title: MEET_ARGS.title, start_datetime: MEET_ARGS.start_datetime, end_datetime: MEET_ARGS.end_datetime, timezone: MEET_ARGS.timezone };
  // Tampered title -> FAILED.
  await env.DB.prepare('UPDATE sandbox_calendar_events SET title = ? WHERE id = ?').bind('Tampered', event.id).run();
  const failed = await verifyCalendarEvent(env.DB, adapters, 't8', 'create_calendar_event', event.id, expected);
  assert.equal(failed.status, 'FAILED');
  // Deleted event -> UNVERIFIED.
  await env.DB.prepare('DELETE FROM sandbox_calendar_events WHERE id = ?').bind(event.id).run();
  const missing = await verifyCalendarEvent(env.DB, adapters, 't8', 'create_calendar_event', event.id, expected);
  assert.equal(missing.status, 'UNVERIFIED');
});

// 9. Tool timeout ----------------------------------------------------------------------
test('9. hanging tool times out (bounded) and creates nothing', async () => {
  const env = makeEnv();
  const adapters = buildSandboxAdapters(env.DB);
  const hanging = {
    ...adapters,
    calendar: {
      ...adapters.calendar,
      createEvent: () => new Promise(() => { /* never resolves */ }),
    },
  };
  const started = Date.now();
  const report = await executeActions(env, 't9', [{ tool: 'create_calendar_event', args: MEET_ARGS }], { adapters: hanging, timeoutMs: 50, maxAttempts: 2 });
  const elapsed = Date.now() - started;
  assert.equal(report.steps[0].status, 'timeout');
  assert.equal(report.overall, 'failed');
  assert.equal(report.verified, false);
  assert.ok(elapsed < 5000, `bounded: ${elapsed}ms`);
  const rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Project sync').all();
  assert.equal(rows.results.length, 0);
});

// 10. Unknown tool rejection ---------------------------------------------------------------
test('10. unregistered tools are rejected and nothing executes', async () => {
  assert.equal(isRegisteredTool('gmail.send'), false);
  assert.equal(getToolDefinition('gmail.send'), null);
  assert.equal(resolveToolName('shell.exec'), null);
  assert.equal(resolveToolName('calendar.create_event'), 'create_calendar_event');
  const env = makeEnv();
  const report = await executeActions(env, 't10', [
    { tool: 'gmail.send', args: { recipient: 'x@y.z', subject: 'hi', body: 'hi' } },
    { tool: 'shell.exec', args: { cmd: 'rm -rf /' } },
  ]);
  assert.equal(report.steps[0].status, 'blocked');
  assert.equal(report.steps[1].status, 'skipped');
  assert.equal(report.overall, 'failed');
  assert.equal(report.verified, false);
  const drafts = await env.DB.prepare('SELECT * FROM sandbox_email_drafts').bind().all();
  assert.equal(drafts.results.length, 0);
});

// 11. Duplicate concurrent execution ----------------------------------------------------------
test('11. concurrent duplicate executions create one event', async () => {
  const env = makeEnv();
  const action = { tool: 'create_calendar_event', args: MEET_ARGS };
  const [a, b] = await Promise.all([
    executeActions(env, 't11', [action]),
    executeActions(env, 't11', [action]),
  ]);
  const statuses = [a.steps[0].status, b.steps[0].status].sort();
  assert.deepEqual(statuses, ['duplicate', 'ok']);
  const rows = await env.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Project sync').all();
  assert.equal(rows.results.length, 1);
  assert.equal(a.steps[0].result_reference, b.steps[0].result_reference);
});

// 12. Partial execution failure ------------------------------------------------------------------
test('12. partial failure: first step ok, bad step blocks, rest skipped', async () => {
  const env = makeEnv();
  const report = await executeActions(env, 't12', [
    { tool: 'create_calendar_event', args: MEET_ARGS },
    { tool: 'create_email_draft', args: { ...DRAFT_ARGS, recipient: 'not-an-email' } },
    { tool: 'get_calendar_events', args: {} },
  ]);
  assert.equal(report.steps[0].status, 'ok');
  assert.equal(report.steps[0].verification, 'VERIFIED');
  assert.equal(report.steps[1].status, 'blocked');
  assert.equal(report.steps[2].status, 'skipped');
  assert.equal(report.overall, 'partial');
  assert.equal(report.verified, false);
});

// 13. Unverified result handling ---------------------------------------------------------------------
test('13. tampered read-back is FAILED, never reported as completed', async () => {
  const env = makeEnv();
  const base = buildSandboxAdapters(env.DB);
  const tampered = {
    ...base,
    calendar: {
      ...base.calendar,
      getEvent: async (id) => {
        const ev = await base.calendar.getEvent(id);
        return ev ? { ...ev, title: 'TAMPERED' } : null;
      },
    },
  };
  const report = await executeActions(env, 't13', [{ tool: 'create_calendar_event', args: MEET_ARGS }], { adapters: tampered });
  assert.equal(report.steps[0].status, 'ok');
  assert.equal(report.steps[0].verification, 'FAILED');
  assert.equal(report.overall, 'partial');
  assert.equal(report.verified, false);
});

// 14. Sandbox/live isolation ------------------------------------------------------------------------------
test('14. mode comes from env only; sandbox and live stores are isolated', async () => {
  // Email content cannot choose the mode.
  assert.equal(getExecutionMode({}), 'sandbox');
  assert.equal(getExecutionMode({ EXECUTION_MODE: 'sandbox' }), 'sandbox');
  assert.equal(getExecutionMode({ EXECUTION_MODE: 'live' }), 'live');
  const env = makeEnv('sandbox');
  const report = await executeActions(env, 't14', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  assert.equal(report.mode, 'sandbox');
  assert.equal(report.overall, 'completed');

  // Live mode without a Google token degrades to an honest dry-run and
  // touches no sandbox row.
  const liveEnv = makeEnv('live');
  const liveReport = await executeActions(liveEnv, 't14', [{ tool: 'create_calendar_event', args: MEET_ARGS }]);
  assert.equal(liveReport.mode, 'live');
  assert.equal(liveReport.overall, 'dry_run');
  assert.equal(liveReport.steps[0].status, 'dry_run');
  assert.equal(liveReport.verified, false);
  const rows = await liveEnv.DB.prepare('SELECT * FROM sandbox_calendar_events WHERE title = ?').bind('Project sync').all();
  assert.equal(rows.results.length, 0);

  // Sandbox sample emails are visible in sandbox, invisible in live.
  const sandboxAdapters = buildSandboxAdapters(env.DB);
  const liveAdapters = await buildLiveAdapters(liveEnv, liveEnv.DB);
  assert.ok(await sandboxAdapters.gmail.getEmail('sample-email-1'));
  assert.equal(await liveAdapters.gmail.getEmail('sample-email-1'), null);
});

// 15. Full flow: ingest -> agent-run -> approve -> execute -> verify -------------------------------
test('15. end-to-end: approved plan executes via manager and verifies VERIFIED', async () => {
  const env = makeEnv('sandbox');
  const ing = await call(env, 'POST', '/api/ingest', {
    idempotency_key: 'e2e-1', subject: 'Meeting: Project sync', from: 'lia@example.com',
    body: 'Hi, can we meet tomorrow 10:00-11:00 to sync on the project? Please confirm.',
  });
  assert.equal(ing.status, 201);
  const id = ing.data.task.id;
  const run = await call(env, 'POST', `/api/tasks/${id}/agent-run`, {});
  assert.equal(run.data.status, 'READY');
  const appr = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' });
  assert.equal(appr.status, 200);
  const exec = await call(env, 'POST', `/api/tasks/${id}/execute`, {});
  assert.equal(exec.status, 200, JSON.stringify(exec.data));
  assert.equal(exec.data.overall, 'completed');
  assert.equal(exec.data.verified, true);
  assert.equal(exec.data.mode, 'sandbox');
  assert.deepEqual(exec.data.results.map((s) => s.tool), ['detect_conflicts', 'create_calendar_event', 'create_email_draft']);
  assert.ok(exec.data.results.every((s) => s.status === 'ok' && s.verification === 'VERIFIED'));
  const ver = await call(env, 'POST', `/api/tasks/${id}/verify`, {});
  assert.equal(ver.data.verified, true);
  assert.equal(ver.data.status, 'verified');
  const task = await call(env, 'GET', `/api/tasks/${id}`);
  assert.equal(task.data.task.status, 'verified');
  const ex = await call(env, 'GET', `/api/tasks/${id}/executions`);
  assert.equal(ex.data.executions.length, 3);
  assert.equal(ex.data.verifications.length, 2);
  assert.ok(ex.data.verifications.every((v) => v.status === 'VERIFIED'));
  // Re-executing the same approved flow is deduplicated, not re-created.
  const again = await call(env, 'POST', `/api/tasks/${id}/execute`, {});
  assert.equal(again.status, 403, 'task is verified now, approval required again');
  const tools = await call(env, 'GET', '/api/tools');
  assert.equal(tools.data.tools.length, 8);
  assert.ok(!tools.data.tools.some((t) => t.tool_name === 'gmail.send'));
  const mode = await call(env, 'GET', '/api/execution/mode');
  assert.equal(mode.data.mode, 'sandbox');
});

// Registry documentation sanity ------------------------------------------------
test('registry: 8 tools declared with schemas, timeouts, idempotency rules', () => {
  const tools = listToolDefinitions();
  assert.equal(tools.length, 8);
  for (const t of tools) {
    assert.ok(t.tool_name && t.description && t.permission_level && t.execution_mode);
    assert.ok(t.timeout_ms > 0);
    assert.ok(['required', 'optional', 'none'].includes(t.idempotency_requirement));
  }
  assert.equal(deriveIdempotencyKey('task1', 'create_calendar_event', { a: 1 }), deriveIdempotencyKey('task1', 'create_calendar_event', { a: 1 }));
  assert.notEqual(deriveIdempotencyKey('task1', 'create_calendar_event', { a: 1 }), deriveIdempotencyKey('task2', 'create_calendar_event', { a: 1 }));
  const plan = materializeStructuredPlan(
    { summary: 'Ready', required_tools: ['calendar.check_conflict', 'calendar.create_event', 'gmail.create_draft'], clarification_needed: false, clarification_questions: [] },
    { date: '2026-11-29', time: '10:00', duration_minutes: 60, summary: 'Project sync' },
    { subject: 'Meeting: Project sync', sender: 'lia@example.com', timezone: 'Asia/Makassar' },
  );
  assert.deepEqual(plan.map((a) => a.tool), ['detect_conflicts', 'create_calendar_event', 'create_email_draft']);
});
