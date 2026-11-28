// Admin authentication (Phase 5.1 audit fix).
//
// Root cause found by the audit: `requireAdmin` in killswitch.ts returned
// `{ ok: true, unprotected: true }` whenever ADMIN_TOKEN was not configured,
// so the kill-switch mutation endpoint was unauthenticated in that case —
// and approve / reject / approval-requests / recover / execute had NO
// server-side authentication at all, only a same-origin header check
// (which non-browser clients do not send, and which proves origin, not
// operator identity). The dashboard warning "admin_unprotected (medium)"
// + "admin tanpa token" was the honest surface of exactly this.
//
// Rule (mode-aware, explicit):
//   - ADMIN_TOKEN configured  -> Bearer / X-Admin-Token must match.
//     Missing or wrong credentials -> 401.
//   - No token + mode sandbox -> allowed, but flagged
//     `unprotected_sandbox`. Every such call logs an `admin_unprotected`
//     security event and the response carries
//     `admin_auth: 'unprotected_sandbox'`, so the demo keeps working while
//     the insecurity stays visible. Sandbox is the default mode and the
//     only mode in which this is possible.
//   - No token + mode live    -> 401 "admin token required in live mode".
//     Sandbox can never silently become production: live mode without a
//     token refuses every admin operation.
//
// The warning must NOT be removed until ADMIN_TOKEN is genuinely configured
// and verified; the dashboard keeps showing "admin tanpa token" until then.
import { getExecutionMode } from '../exec/adapters.ts';
import { logSecurityEvent } from './monitor.ts';

export type AdminAuthMode = 'token' | 'unprotected_sandbox' | 'blocked';

export type AdminAuthResult =
  | { ok: true; mode: 'token'; unprotected?: false }
  | { ok: true; mode: 'unprotected_sandbox'; unprotected: true }
  | { ok: false; status: number; error: string; mode: 'blocked' };

export function requireAdminAuth(
  req: Request,
  env: { ADMIN_TOKEN?: string; EXECUTION_MODE?: string },
): AdminAuthResult {
  const token = env.ADMIN_TOKEN;
  if (token) {
    const header = req.headers.get('Authorization') ?? '';
    const xToken = req.headers.get('X-Admin-Token') ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : xToken;
    if (provided && provided === token) return { ok: true, mode: 'token' };
    return { ok: false, status: 401, error: 'admin token required', mode: 'blocked' };
  }
  if (getExecutionMode(env) === 'live') {
    return { ok: false, status: 401, error: 'admin token required in live mode', mode: 'blocked' };
  }
  return { ok: true, mode: 'unprotected_sandbox', unprotected: true };
}

/** Log an unprotected admin call (sandbox, no token) as a security event.
 *  Best-effort: logging must never break the request it reports on. */
export async function logUnprotectedAdmin(
  db: D1Database,
  action: string,
  detail = '',
): Promise<void> {
  await logSecurityEvent(db, {
    eventType: 'admin_unprotected',
    severity: 'medium',
    detail: `${action} without ADMIN_TOKEN configured (sandbox)${detail ? ` — ${detail}` : ''}`,
  });
}
