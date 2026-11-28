// Dashboard tests (Phase 5): the production dashboard must be real-data only,
// use the native dialog + responsive-table patterns, and stay in sync with
// the embedded fallback copy in src/dashboard.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf-8');
const dashboardTs = readFileSync(path.join(ROOT, 'src', 'dashboard.ts'), 'utf-8');

const STAGES = [
  'EMAIL INGESTION', 'CLASSIFICATION', 'TASK EXTRACTION', 'CONTEXT RETRIEVAL',
  'AUTONOMOUS PLANNING', 'POLICY CHECK', 'APPROVAL IF REQUIRED',
  'TOOL EXECUTION', 'INDEPENDENT VERIFICATION', 'COMPLETION',
];

test('embedded dashboard copy matches public/index.html', () => {
  const m = dashboardTs.match(/export const DASHBOARD_HTML = (".*");\s*$/s);
  assert.ok(m, 'dashboard.ts must export DASHBOARD_HTML');
  assert.equal(JSON.parse(m[1]), html);
});

test('all 16 named components are present', () => {
  const markers = {
    SystemStatusIndicator: 'id="topStatus"',
    MetricCard: 'id="metricGrid"',
    AgentWorkflow: 'id="pipelineWrap"',
    ActivityTimeline: 'id="activityTimeline"',
    TaskTable: 'id="taskTable"',
    TaskDetailPanel: 'id="taskDialog"',
    ApprovalCard: 'id="dlgApproval"',
    SecurityEventCard: 'id="secEventList"',
    KillSwitchPanel: 'id="killSwitchPanel"',
    ExecutionTrace: 'id="dlgTrace"',
    AuditLogTable: 'id="auditTable"',
    ReliabilityChart: 'id="reliabilityChart"',
    EmptyState: 'emptyBlock(',
    LoadingState: 'loadingBlock(',
    ErrorState: 'errorBlock(',
    ConfirmationDialog: 'id="confirmDialog"',
  };
  for (const [name, marker] of Object.entries(markers)) {
    assert.ok(html.includes(marker), `${name} missing (marker: ${marker})`);
  }
});

test('pipeline shows all 10 real stages', () => {
  for (const stage of STAGES) assert.ok(html.includes(stage), `missing stage ${stage}`);
  // The mapping comment documents the stage -> backend-state mapping.
  assert.ok(html.includes('Pipeline stage -> backend state mapping'));
});

test('no fake metrics or sample data in production markup', () => {
  for (const banned of ['lorem', 'Lorem', 'contoh data', 'sample data', 'data contoh', '1,234', '99.9%']) {
    assert.ok(!html.includes(banned), `banned placeholder string present: ${banned}`);
  }
  // Metric values come from the live API only.
  for (const src of ['m.tasks.received', 'm.tasks.completed', 'm.unverified_actions', 'm.security_rejections', 'm.pending_approvals', 'm.retries']) {
    assert.ok(html.includes(src), `metric card must read live data: ${src}`);
  }
  // No external resources (no CDN): the dashboard is self-contained.
  // The only <link> allowed is the inline data-URI favicon.
  assert.ok(!/src="https?:\/\//.test(html), 'no external scripts allowed');
  assert.ok(!/href="https?:\/\//.test(html), 'no external stylesheets allowed');
  const links = [...html.matchAll(/<link[^>]*>/g)].map((m) => m[0]);
  for (const l of links) assert.ok(l.includes('href="data:'), `only data-URI links allowed, found: ${l}`);
});

test('native dialog + responsive table patterns', () => {
  assert.ok(html.includes('<meta name="color-scheme" content="dark">'), 'color-scheme meta required');
  assert.ok(html.includes('<dialog id="confirmDialog"'), 'confirmation must use native <dialog>');
  assert.ok(html.includes('closedby="any"'), 'dialog should declare closedby');
  assert.ok(html.includes('showModal()'), 'dialog must open with showModal()');
  assert.ok(!html.includes('window.confirm'), 'window.confirm must be replaced by ConfirmationDialog');
  assert.ok(!html.includes('window.alert'), 'window.alert must be replaced by ConfirmationDialog');
  // Responsive table: semantic table, keyboard-scrollable wrapper, stacked labels.
  assert.ok(html.includes('role="region"'), 'table wrapper needs role=region');
  assert.ok(html.includes('data-label='), 'stacked mobile cells need data-label');
  assert.ok(html.includes('@container (width < 640px)'), 'table must use container queries for stacking');
  // No horizontal-scroll hacks on the page itself.
  assert.ok(!/html\s*{[^}]*overflow-x:\s*hidden/.test(html), 'never overflow-x:hidden on html');
  assert.ok(!/body\s*{[^}]*overflow-x:\s*hidden/.test(html), 'never overflow-x:hidden on body');
});

test('admin token is memory-only and kill switch keeps both scopes', () => {
  assert.ok(html.includes('id="adminToken"'), 'admin token input must be kept');
  assert.ok(!html.includes('localStorage'), 'admin token must never touch localStorage');
  assert.ok(!html.includes('sessionStorage'), 'admin token must never touch sessionStorage');
  assert.ok(html.includes('data-ks-scope="execution"') || html.includes("scopeCard(\"execution\""), 'execution scope toggle required');
  assert.ok(html.includes('data-ks-scope="account"') || html.includes("scopeCard(\"account\""), 'account scope toggle required');
});

test('mobile + accessibility basics', () => {
  assert.ok(html.includes('viewport-fit=cover'), 'viewport must declare viewport-fit=cover');
  assert.ok(html.includes('aria-label="Buka navigasi"'), 'hamburger needs an accessible name');
  assert.ok(html.includes('min-height: var(--target)'), 'controls must use the touch-target token');
  assert.ok(html.includes('@media (pointer: coarse)'), 'coarse-pointer 44px targets required');
});
