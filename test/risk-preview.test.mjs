// Feature 6.1 — Action Risk Preview tests (15 cases).
// The preview is read-only: it must never execute, never create
// approvals, never change a task, and never invent data. Tests cover the
// deterministic classifier, the endpoint (no-conflict + conflict),
// missing/incomplete data, the destructive/unknown-tool case, the
// no-execution guarantee, approval payload integrity, auth, and the
// dashboard panel mount point.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';
import {
  classifyToolRisk,
  overallRisk,
  eventsOverlap,
  buildRiskPreview,
} from '../src/lib/security/risk.ts';

// ---- Generic fake D1 (same design as the Phase 3 execution tests) --------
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
      oauth_states: [],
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
  _where(sql, params, startIdx = 0) {
    const m = sql.match(/WHERE\s+(.+?)(?:\s+ORDER BY|\s+LIMIT|$)/is);
    if (!m) return () => true;
    const clauses = m[1].split(/\s+AND\s+/i);
    let pi = startIdx;
    const preds = clauses.map((c) => {
      const t = c.trim();
      const mn = t.match(/(\w+)\s+IS\s+(NOT\s+)?NULL/i);
      if (mn) {
        const [, col, not] = mn;
        return (row) => (not ? row[col] !== null && row[col] !== undefined : row[col] === null || row[col] === undefined);
      }
      const mm = t.match(/(\w+)\s*(!=|>=|<=|=|>|<)\s*\?/);
      if (!mm) return () => true;
      const [, col, op] = mm;
      const val = params[pi++];
      if (op === '=') return (row) => row[col] === val;
      if (op === '!=') return (row) => row[col] !== val;
      if (op === '>') return (row) => row[col] > val;
      if (op === '<') return (row) => row[col] < val;
      if (op === '>=') return (row) => row[col] >= val;
      return (row) => row[col] <= val;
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
            const pred = db._where(`WHERE ${wherePart}`, p, setCols.length);
            let changes = 0;
            for (const row of db.tables[table] ?? []) {
              if (pred(row)) {
                setCols.forEach((c, i) => { row[c] = p[i]; });
                changes++;
              }
            }
            return { meta: { changes } };
          }
          const del = sql.match(/^\s*DELETE\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/is);
          if (del) {
            const [, table, wherePart] = del;
            const pred = db._where(`WHERE ${wherePart}`, p, 0);
            const before = (db.tables[table] ?? []).length;
            db.tables[table] = (db.tables[table] ?? []).filter((r) => !pred(r));
            return { meta: { changes: before - (db.tables[table] ?? []).length } };
          }
          const ins = sql.match(/INSERT INTO\s+(\w+)\s*\(([^)]+)\)/i);
          if (ins) {
            const [, table, colsRaw] = ins;
            const cols = colsRaw.split(',').map((c) => c.trim());
            const valsRaw = sql.match(/VALUES\s*\(([^)]+)\)/i);
            const vals = valsRaw ? valsRaw[1].split(',').map((v) => v.trim()) : [];
            const row = {};
            const paramIdx = [];
            let pi = 0;
            cols.forEach((c, i) => {
              if (vals[i] && vals[i].toUpperCase() === 'NULL') { row[c] = null; paramIdx[i] = -1; }
              else { row[c] = p[pi]; paramIdx[i] = pi; pi++; }
            });
            const conflict = sql.match(/ON CONFLICT\((\w+)\) DO NOTHING/i);
            if (conflict) {
              const col = conflict[1];
              const idx = cols.indexOf(col);
              const exists = (db.tables[table] ?? []).some((r) => r[col] === p[paramIdx[idx]]);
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

async function callRaw(env, method, path) {
  const res = await worker.fetch(new Request(`https://test.invalid${path}`, { method }), env);
  return { status: res.status, text: await res.text() };
}

const MEET_BODY = 'Hi, can we meet tomorrow 10:00-11:00 to sync on the project? Please confirm.';

async function fullFlow(env, key, subject, from, body) {
  const ing = await call(env, 'POST', '/api/ingest', { idempotency_key: key, subject, from, body });
  assert.equal(ing.status, 201, JSON.stringify(ing.data));
  const id = ing.data.task.id;
  const run = await call(env, 'POST', `/api/tasks/${id}/agent-run`, {});
  return { id, run };
}

async function plannedTask(env, key = 'risk-planned') {
  const { id, run } = await fullFlow(env, key, 'Meeting: Project sync', 'lia@example.com', MEET_BODY);
  assert.equal(run.data.status, 'READY', JSON.stringify(run.data));
  return id;
}

function snapshot(env) {
  return JSON.stringify({
    tasks: env.DB.tables.tasks,
    events: env.DB.tables.sandbox_calendar_events,
    drafts: env.DB.tables.sandbox_email_drafts,
    approvals: env.DB.tables.approval_requests,
    executions: env.DB.tables.tool_executions,
    audit: env.DB.tables.audit_log,
  });
}

// 1. Risk classification -------------------------------------------------------
test('1. risk classification: read-only LOW, external writes MEDIUM, unknown HIGH', () => {
  assert.equal(classifyToolRisk('calendar.check_conflict'), 'low');
  assert.equal(classifyToolRisk('calendar.create_event'), 'medium');
  assert.equal(classifyToolRisk('gmail.create_draft'), 'medium');
  assert.equal(classifyToolRisk('calendar.delete_event'), 'high');
  assert.equal(classifyToolRisk('gmail.send'), 'high');
  assert.equal(classifyToolRisk(''), 'high');
});

test('2. overall risk: empty LOW, max wins, unknown action stays UNKNOWN', () => {
  assert.equal(overallRisk([]).level, 'low');
  assert.equal(overallRisk([{ risk: 'low' }]).level, 'low');
  assert.equal(overallRisk([{ risk: 'low' }, { risk: 'medium' }]).level, 'medium');
  assert.equal(overallRisk([{ risk: 'medium' }, { risk: 'high' }]).level, 'high');
  assert.equal(overallRisk([{ risk: 'medium' }, { risk: 'unknown' }]).level, 'unknown');
});

test('3. eventsOverlap: overlap true, adjacent and disjoint false', () => {
  assert.equal(eventsOverlap('2026-11-29T12:30', '2026-11-29T13:30', '2026-11-29T12:00:00', '2026-11-29T13:00:00'), true);
  assert.equal(eventsOverlap('2026-11-29T11:00', '2026-11-29T12:00', '2026-11-29T12:00:00', '2026-11-29T13:00:00'), false);
  assert.equal(eventsOverlap('2026-11-29T14:00', '2026-11-29T15:00', '2026-11-29T12:00:00', '2026-11-29T13:00:00'), false);
});

// 4. Preview endpoint — no conflict -------------------------------------------
test('4. preview: READY meeting plan, no conflict — MEDIUM, 3 actions, will-not-do present', async () => {
  const env = makeEnv();
  const id = await plannedTask(env);
  const res = await call(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const p = res.data.preview;
  assert.equal(p.task_id, id);
  assert.equal(p.overall_risk, 'medium');
  assert.equal(p.actions.length, 3);
  assert.deepEqual(p.actions.map((a) => a.tool), ['calendar.check_conflict', 'calendar.create_event', 'gmail.create_draft']);
  assert.deepEqual(p.actions.map((a) => a.risk), ['low', 'medium', 'medium']);
  assert.ok(p.actions.every((a) => a.verified === true));
  assert.equal(p.conflicts.status, 'checked');
  assert.deepEqual(p.conflicts.events, []);
  assert.ok(p.will_not_do.some((w) => w.includes('Will not send any email')));
  assert.equal(p.approval.required, true);
  assert.equal(p.approval.payload_bound, true);
  assert.equal(p.approval.single_use, true);
  assert.equal(p.approval.expires_in, '24 hours');
  assert.equal(p.sources.plan, true);
  assert.equal(p.sources.extraction, true);
  assert.equal(p.sources.conflicts_checked, true);
  assert.ok(!JSON.stringify(res.data).includes('test-admin-token'));
});

// 5. Preview endpoint — conflicting calendar information ----------------------
test('5. preview: overlapping seeded event is listed as a real conflict', async () => {
  const env = makeEnv();
  const { id, run } = await fullFlow(env, 'risk-conflict', 'Meeting: Lunch sync', 'lia@example.com', 'Hi, can we meet tomorrow 12:30-13:30 to sync on the project? Please confirm.');
  assert.equal(run.data.status, 'READY', JSON.stringify(run.data));
  // Seed an event overlapping the extracted window (+30m..+90m), so the
  // test is deterministic regardless of the clock or the extractor's date.
  const taskRes = await call(env, 'GET', `/api/tasks/${id}`);
  const ext = taskRes.data.task.extraction;
  const [hh, mm] = ext.time.split(':').map(Number);
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const base = hh * 60 + mm;
  env.DB.tables.sandbox_calendar_events.push({
    id: 'overlap-event-1', task_id: null, title: 'Lunch with client', description: 'Quarterly catch-up',
    start_datetime: `${ext.date}T${fmt(base + 30)}:00`, end_datetime: `${ext.date}T${fmt(base + 90)}:00`,
    timezone: 'Asia/Makassar', attendees_json: '[]', external_event_id: null, idempotency_key: 'seed-overlap-1',
    created_at: '2026-11-28T02:00:00.000Z', updated_at: '2026-11-28T02:00:00.000Z',
  });
  const res = await call(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const p = res.data.preview;
  assert.equal(p.conflicts.status, 'checked');
  assert.equal(p.conflicts.events.length, 1);
  assert.equal(p.conflicts.events[0].title, 'Lunch with client');
  // The event action still shows the exact proposed change.
  const create = p.actions.find((a) => a.tool === 'calendar.create_event');
  assert.ok(create.target.includes('12:30'));
  assert.equal(p.overall_risk, 'medium');
});

// 6. Missing or incomplete task data -------------------------------------------
test('6. preview: task with no plan degrades to UNKNOWN, never invents data', async () => {
  const env = makeEnv();
  const ing = await call(env, 'POST', '/api/ingest', { idempotency_key: 'risk-noplan', subject: 'Hello', from: 'a@example.com', body: 'Just saying hi.' });
  assert.equal(ing.status, 201, JSON.stringify(ing.data));
  const res = await call(env, 'GET', `/api/tasks/${ing.data.task.id}/risk-preview`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.preview.overall_risk, 'unknown');
  assert.deepEqual(res.data.preview.actions, []);
  assert.equal(res.data.preview.conflicts.status, 'not_assessed');
});

test('7. preview: clarification plan (no date/time) — no actions, LOW, conflicts skipped', async () => {
  const env = makeEnv();
  const { id, run } = await fullFlow(env, 'risk-clarify', 'Meeting: catch up', 'lia@example.com', 'Hi, can we meet tomorrow to catch up?');
  assert.equal(run.data.status, 'NEEDS_CLARIFICATION', JSON.stringify(run.data));
  const res = await call(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const p = res.data.preview;
  assert.deepEqual(p.actions, []);
  assert.equal(p.overall_risk, 'low');
  assert.equal(p.conflicts.status, 'skipped');
});

test('8. builder: planned tool dropped for missing data is shown as UNKNOWN, not omitted', () => {
  const p = buildRiskPreview({
    taskId: 't-synthetic',
    plan: { summary: 'Ready', required_tools: ['calendar.create_event', 'gmail.create_draft'], clarification_needed: false, clarification_questions: [] },
    legacyPlan: null,
    extraction: { date: null, time: null, duration_minutes: null, summary: 'Meet soon' },
    subject: 'Meeting',
    sender: 'lia@example.com',
    timezone: 'Asia/Makassar',
    conflicts: { status: 'skipped', events: [], reason: 'No time range.' },
  });
  const create = p.actions.find((a) => a.tool === 'calendar.create_event');
  assert.ok(create, 'dropped create_event must still appear');
  assert.equal(create.risk, 'unknown');
  assert.equal(create.verified, false);
  assert.equal(p.overall_risk, 'unknown');
});

// 9. Destructive action classification -----------------------------------------
test('9. builder: unknown/destructive tool classifies HIGH and drives overall HIGH', () => {
  const p = buildRiskPreview({
    taskId: 't-destructive',
    plan: null,
    legacyPlan: { summary: 'Legacy', actions: [{ tool: 'calendar.delete_event', args: { event_id: 'sample-event-1' } }] },
    extraction: { date: '2026-11-29', time: '10:00', duration_minutes: 60, summary: 'Delete it' },
    subject: 'Delete',
    sender: 'lia@example.com',
    timezone: 'Asia/Makassar',
    conflicts: { status: 'skipped', events: [], reason: 'No time range.' },
  });
  assert.equal(p.actions.length, 1);
  assert.equal(p.actions[0].tool, 'calendar.delete_event');
  assert.equal(p.actions[0].risk, 'high');
  assert.equal(p.overall_risk, 'high');
});

// 10. No accidental execution ----------------------------------------------------
test('10. preview: no execution, no approvals, no task change — DB identical', async () => {
  const env = makeEnv();
  const id = await plannedTask(env);
  const before = snapshot(env);
  const beforeTask = JSON.stringify(env.DB.tables.tasks.find((t) => t.id === id));
  const res = await call(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 200);
  assert.equal(snapshot(env), before, 'preview must not write anything');
  assert.equal(JSON.stringify(env.DB.tables.tasks.find((t) => t.id === id)), beforeTask);
});

// 11. Approval payload integrity -------------------------------------------------
test('11. preview: approval payload hash unchanged and approval still valid', async () => {
  const env = makeEnv();
  const id = await plannedTask(env);
  const appr = await call(env, 'POST', `/api/tasks/${id}/approve`, { approved_by: 'test' });
  assert.equal(appr.status, 200, JSON.stringify(appr.data));
  const get1 = await call(env, 'GET', `/api/tasks/${id}/approval`);
  const hash1 = get1.data.approval_request.payload_hash;
  assert.ok(hash1);
  const res = await call(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 200);
  const get2 = await call(env, 'GET', `/api/tasks/${id}/approval`);
  assert.equal(get2.data.approval_request.payload_hash, hash1);
  assert.equal(get2.data.approval_request.status, 'approved');
});

// 12. Auth, 404, UI --------------------------------------------------------------
test('12. preview: requires admin token (401 without)', async () => {
  const env = makeEnv();
  const id = await plannedTask(env);
  const res = await callNoAuth(env, 'GET', `/api/tasks/${id}/risk-preview`);
  assert.equal(res.status, 401);
});

test('13. preview: unknown task id returns 404', async () => {
  const env = makeEnv();
  const res = await call(env, 'GET', '/api/tasks/no-such-task/risk-preview');
  assert.equal(res.status, 404);
});

test('14. dashboard: Risk Preview panel mounts before the Approval section', async () => {
  const env = makeEnv();
  const { text } = await callRaw(env, 'GET', '/');
  assert.ok(text.includes('id="dlgRiskPreview"'), 'mount point missing');
  assert.ok(text.includes('Pratinjau Risiko'), 'panel heading missing');
  assert.ok(text.includes('function renderRiskPreview'), 'renderer missing');
  assert.ok(text.indexOf('dlgRiskPreview') < text.indexOf('dlgApproval'), 'preview must render before the approval section');
});

test('15. dashboard: panel reuses existing responsive classes only (no new CSS)', async () => {
  const env = makeEnv();
  const { text } = await callRaw(env, 'GET', '/');
  // The renderer builds only with the existing callout/pill/trace classes.
  const fnStart = text.indexOf('/* ================= Feature 6.1');
  const fnEnd = text.indexOf('/* ================= Component 6', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'Feature 6.1 block not found');
  const fn = text.slice(fnStart, fnEnd);
  assert.ok(fn.includes('callout') && fn.includes('pill') && fn.includes('trace'), 'panel must use existing classes');
  assert.ok(!fn.includes('<style'), 'panel must not inject new CSS');
});
