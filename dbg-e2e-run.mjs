const AUTO_ID = new Set(['audit_log', 'task_transitions', 'approvals', 'tool_executions', 'verification_results', 'execution_errors']);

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
            if (/ON CONFLICT\(key\) DO UPDATE/i.test(sql)) {
              db.settings.set(p[0], p[1]);
            } else if (sql.includes("'kill_switch'")) {
              db.settings.set('kill_switch', p[0]);
            } else {
              db.settings.set(p[0], p[1]);
            }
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


function makeEnv(mode = 'sandbox') {
  return { DB: new FakeD1(), TIMEZONE: 'Asia/Makassar', EXECUTION_MODE: mode };
}


import worker from './src/index.ts';
async function call(env, method, path, body) {
  const res = await worker.fetch(new Request('https://test.invalid' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: res.status, data: await res.json() };
}
const env = makeEnv('sandbox');
const ing = await call(env, 'POST', '/api/ingest', { idempotency_key: 'e2e-1', subject: 'Meeting: Project sync', from: 'lia@example.com', body: 'Hi, can we meet tomorrow 10:00-11:00 to sync on the project? Please confirm.' });
console.log('ingest:', ing.status);
const id = ing.data.task.id;
const run = await call(env, 'POST', '/api/tasks/' + id + '/agent-run', {});
console.log('agent-run:', run.data.status, 'source:', run.data.source, 'plan:', JSON.stringify(run.data.plan), 'extraction:', JSON.stringify(run.data.extraction));
const appr = await call(env, 'POST', '/api/tasks/' + id + '/approve', { approved_by: 'test' });
console.log('approve:', appr.status);
const exec = await call(env, 'POST', '/api/tasks/' + id + '/execute', {});
console.log('execute:', JSON.stringify(exec.data, null, 1).slice(0, 2500));
