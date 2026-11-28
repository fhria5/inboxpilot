// Kill switch (Phase 4): two scopes, state in D1 (survives Worker restarts).
// - account: stops new task execution — ingest and agent-run are rejected.
// - execution: prevents new side effects — the executor refuses write steps.
// The legacy settings key `kill_switch` is the execution scope (kept for
// backward compatibility and synced whenever the execution scope changes).
// Activation pauses tasks in planned/awaiting_approval (status -> blocked,
// prior status saved in a recovery record); deactivation restores them.
// Nothing can reverse a side effect that already completed externally.
// Admin mutation requires ADMIN_TOKEN (Worker secret) when configured:
// Authorization: Bearer <token> (or X-Admin-Token). Without a token the
// endpoint still works in SANDBOX mode only, and every such call logs an
// `admin_unprotected` security event (see security/admin.ts); in LIVE mode
// without a token admin operations are refused outright, so sandbox can
// never silently become production.
import { nowIso, audit } from '../db.ts';
import { setKillSwitch } from '../safety.ts';

export type KillSwitchScope = 'account' | 'execution';

export interface KillSwitchState {
  account: boolean;
  execution: boolean;
  admin_protected: boolean;
}

function stateRow(db: D1Database, scope: string) {
  return db.prepare('SELECT * FROM kill_switch_state WHERE scope = ?').bind(scope).first<{
    scope: string;
    enabled: number;
    actor: string | null;
    reason: string | null;
    created_at: string | null;
    updated_at: string | null;
  }>();
}

export async function getKillSwitchState(db: D1Database): Promise<{ account: boolean; execution: boolean }> {
  const account = await stateRow(db, 'account');
  const execution = await stateRow(db, 'execution');
  // Legacy settings key is authoritative for the execution scope.
  const legacy = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('kill_switch').first<{ value: string }>();
  return {
    account: account?.enabled === 1,
    execution: execution?.enabled === 1 || legacy?.value === '1',
  };
}

export interface KillSwitchScopeDetail {
  enabled: boolean;
  actor: string | null;
  reason: string | null;
  /** Last state change (updated_at); null when the scope was never set. */
  updated_at: string | null;
}

/** Per-scope persisted state, including who changed it last and when.
 *  A scope with no row has never been set (defaults to disabled). */
export async function getKillSwitchDetail(
  db: D1Database,
): Promise<{ account: KillSwitchScopeDetail; execution: KillSwitchScopeDetail }> {
  const account = await stateRow(db, 'account');
  const execution = await stateRow(db, 'execution');
  const legacy = await db.prepare('SELECT value FROM settings WHERE key = ?').bind('kill_switch').first<{ value: string }>();
  return {
    account: {
      enabled: account?.enabled === 1,
      actor: account?.actor ?? null,
      reason: account?.reason ?? null,
      updated_at: account?.updated_at ?? null,
    },
    execution: {
      enabled: execution?.enabled === 1 || legacy?.value === '1',
      actor: execution?.actor ?? null,
      reason: execution?.reason ?? null,
      updated_at: execution?.updated_at ?? null,
    },
  };
}

export async function isAccountBlocked(db: D1Database): Promise<boolean> {
  return (await getKillSwitchState(db)).account;
}

export async function isExecutionBlocked(db: D1Database): Promise<boolean> {
  const s = await getKillSwitchState(db);
  return s.account || s.execution;
}

async function writeScopeState(
  db: D1Database,
  scope: KillSwitchScope,
  enabled: boolean,
  actor: string,
  reason: string,
): Promise<boolean> {
  try {
    const now = nowIso();
    const existing = await stateRow(db, scope);
    if (existing) {
      await db
        .prepare('UPDATE kill_switch_state SET enabled = ?, actor = ?, reason = ?, updated_at = ? WHERE scope = ?')
        .bind(enabled ? 1 : 0, actor, reason, now, scope)
        .run();
    } else {
      await db
        .prepare('INSERT INTO kill_switch_state (scope, enabled, actor, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(scope, enabled ? 1 : 0, actor, reason, now, now)
        .run();
    }
    return true;
  } catch {
    return false;
  }
}

async function pausePendingTasks(db: D1Database): Promise<string[]> {
  const paused: string[] = [];
  for (const status of ['planned', 'awaiting_approval']) {
    const rows = (
      await db.prepare('SELECT * FROM tasks WHERE status = ?').bind(status).all<{ id: string; status: string }>()
    ).results;
    for (const row of rows) {
      const prior = row.status;
      await db.prepare("UPDATE tasks SET status = ? WHERE id = ?").bind('blocked', row.id).run();
      paused.push(`${row.id}:${prior}`);
    }
  }
  if (paused.length > 0) {
    const now = nowIso();
    await db
      .prepare('INSERT INTO recovery_records (task_id, type, status, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(null, 'kill_switch_pause', 'active', JSON.stringify({ paused }), now, now)
      .run();
  }
  return paused;
}

async function restorePausedTasks(db: D1Database): Promise<string[]> {
  const restored: string[] = [];
  const rec = await db
    .prepare("SELECT * FROM recovery_records WHERE type = ? AND status = ? ORDER BY id DESC LIMIT 1")
    .bind('kill_switch_pause', 'active')
    .first<{ id: number; data_json: string | null }>();
  if (!rec) return restored;
  try {
    const paused: string[] = JSON.parse(rec.data_json ?? '{"paused":[]}').paused ?? [];
    for (const entry of paused) {
      const [id, prior] = String(entry).split(':');
      if (!id || !prior) continue;
      const current = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<{ status: string }>();
      if (current?.status === 'blocked') {
        await db.prepare('UPDATE tasks SET status = ? WHERE id = ?').bind(prior, id).run();
        restored.push(id);
      }
    }
  } catch {
    // A corrupt pause record must not block kill-switch deactivation.
  }
  const now = nowIso();
  await db.prepare('UPDATE recovery_records SET status = ?, updated_at = ? WHERE id = ?').bind('resolved', now, rec.id).run();
  return restored;
}

export interface KillSwitchChange {
  scope: KillSwitchScope;
  enabled: boolean;
  state_persisted: boolean;
  paused: string[];
  restored: string[];
}

export async function setKillSwitchState(
  db: D1Database,
  scope: KillSwitchScope,
  enabled: boolean,
  actor: string,
  reason: string,
): Promise<KillSwitchChange> {
  const persisted = await writeScopeState(db, scope, enabled, actor, reason);
  if (scope === 'execution') {
    await setKillSwitch(db, enabled);
  }
  let paused: string[] = [];
  let restored: string[] = [];
  if (enabled) {
    paused = await pausePendingTasks(db);
  } else {
    restored = await restorePausedTasks(db);
  }
  await audit(db, null, enabled ? 'kill_switch_activated' : 'kill_switch_deactivated', `scope=${scope} by=${actor} reason=${reason}`, {
    actor,
    eventType: 'admin',
  });
  return { scope, enabled, state_persisted: persisted, paused, restored };
}

/** Admin authentication. Moved to security/admin.ts (Phase 5.1): the old
 *  function returned `{ ok: true, unprotected: true }` when no ADMIN_TOKEN
 *  was configured, which silently left the endpoint unauthenticated.
 *  `requireAdminAuth` keeps that sandbox allowance explicit and refuses
 *  admin operations outright in live mode without a token. */
export { requireAdminAuth as requireAdmin } from './admin.ts';

/** Same-origin check for state-changing browser calls (CSRF mitigation).
 *  Requests without an Origin header (curl, tests, server-to-server) are
 *  allowed. A mismatched Origin is rejected. This is a browser-client
 *  mitigation, not a substitute for admin authentication.
 *
 *  Policy (mode-aware, 28 Nov 2026): the check is enforced ONLY when the
 *  caller authenticated via the no-token sandbox allowance
 *  (`unprotected_sandbox`). A valid ADMIN_TOKEN already proves the operator
 *  — the token lives in browser memory, is never a cookie, and cannot be
 *  attached by a cross-origin page — so token-authenticated requests skip
 *  this check. Some legitimate browser contexts (e.g. Chrome on Android)
 *  send an Origin that does not match the Worker URL, and blocking them
 *  broke the dashboard's own Approve button. */
export function checkSameOrigin(req: Request, allowedOrigins?: string[]): boolean {
  const origin = req.headers.get('Origin');
  if (!origin) return true;
  if (allowedOrigins && allowedOrigins.length > 0) return allowedOrigins.includes(origin);
  const url = new URL(req.url);
  try {
    return new URL(origin).origin === url.origin;
  } catch {
    return false;
  }
}
