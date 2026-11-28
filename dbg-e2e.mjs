import fs from 'node:fs';
const src = fs.readFileSync('test/execution.test.mjs', 'utf8');
const start = src.indexOf("const AUTO_ID");
const end = src.indexOf("function makeEnv");
const prelude = src.slice(start, end);
const makeEnvSrc = src.slice(src.indexOf("function makeEnv"), src.indexOf("async function call"));
const debug = prelude + '\n' + makeEnvSrc + `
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
`;
fs.writeFileSync('./dbg-e2e-run.mjs', debug);
