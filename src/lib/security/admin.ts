// Admin authentication (Phase 5.2: fail closed).
//
// Rule: ADMIN_TOKEN is REQUIRED for every admin/operator operation.
//   - ADMIN_TOKEN configured  -> Bearer token or X-Admin-Token must match
//     (constant-time comparison). Missing or wrong credentials -> 401.
//   - ADMIN_TOKEN not configured -> 401 "admin token is not configured".
//     There is no unauthenticated fallback in ANY mode. The deployed
//     Worker is production, and EXECUTION_MODE (sandbox/live) only selects
//     which Google adapters run — sandbox data is isolated D1 data, never
//     a real account — it never changes who may call admin operations.
//     The Phase 5.1 "unprotected_sandbox" allowance was removed in
//     Phase 5.2: on a public URL it let anyone approve, execute and flip
//     the kill switch with no credential at all.
//
// The dashboard warning "admin_unprotected" is driven by real backend
// state: GET /api/health reports admin_configured, and failed admin calls
// are logged as security events (auth_failure / admin_unprotected).
// The warning clears only when ADMIN_TOKEN is genuinely configured.
import { logSecurityEvent } from './monitor.ts';
import { authFailureSampler } from './ratelimit.ts';

export type AdminAuthMode = 'token' | 'blocked';

export type AdminAuthResult =
  | { ok: true; mode: 'token'; unprotected?: false }
  | { ok: false; status: number; error: string; mode: 'blocked' };

/** Constant-time string comparison over UTF-8 bytes (no early exit on
 *  content, so the comparison time does not leak how much matched). */
export function safeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export function requireAdminAuth(
  req: Request,
  env: { ADMIN_TOKEN?: string; EXECUTION_MODE?: string },
): AdminAuthResult {
  const token = env.ADMIN_TOKEN;
  if (!token) {
    return { ok: false, status: 401, error: 'admin token is not configured', mode: 'blocked' };
  }
  const header = req.headers.get('Authorization') ?? '';
  const xToken = req.headers.get('X-Admin-Token') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : xToken;
  if (provided && safeEqual(provided, token)) return { ok: true, mode: 'token' };
  return { ok: false, status: 401, error: 'admin token required', mode: 'blocked' };
}

/** Log a failed admin call with a configured token (wrong or missing
 *  credentials) as a security event. Best-effort: logging must never
 *  break the request it reports on. */
export async function logAuthFailure(
  db: D1Database,
  action: string,
  detail = '',
): Promise<void> {
  await logSecurityEvent(db, {
    eventType: 'auth_failure',
    severity: 'medium',
    detail: `${action}: admin authentication failed${detail ? ` — ${detail}` : ''}`,
  });
}

/** Log an admin attempt while no ADMIN_TOKEN is configured (real backend
 *  state, not a guess). Best-effort: logging must never break the
 *  request it reports on. */
export async function logUnprotectedAdmin(
  db: D1Database,
  action: string,
  detail = '',
): Promise<void> {
  await logSecurityEvent(db, {
    eventType: 'admin_unprotected',
    severity: 'medium',
    detail: `${action} without ADMIN_TOKEN configured${detail ? ` — ${detail}` : ''}`,
  });
}

/** Sampled variants (Phase 5.3, B2): bound the D1 writes from failed admin
 *  calls so a flood cannot exhaust the platform quotas. The 401 itself is
 *  untouched — only the logging is sampled. First failures per IP+action
 *  log individually; a suppressed burst produces exactly one summary row
 *  when its window rolls over. The IP is a sampling key only and is never
 *  persisted. */
export async function logAuthFailureSampled(
  db: D1Database,
  ip: string,
  action: string,
  detail = '',
): Promise<void> {
  const s = authFailureSampler.check(`${ip}:${action}`);
  if (s.flushSummary) {
    await logSecurityEvent(db, {
      eventType: 'auth_failure',
      severity: 'medium',
      detail: `${action}: ${s.flushSummary.count} further failed attempts suppressed in 60s window`,
    });
  }
  if (s.log) await logAuthFailure(db, action, detail);
}

export async function logUnprotectedAdminSampled(
  db: D1Database,
  ip: string,
  action: string,
  detail = '',
): Promise<void> {
  const s = authFailureSampler.check(`${ip}:${action}`);
  if (s.flushSummary) {
    await logSecurityEvent(db, {
      eventType: 'admin_unprotected',
      severity: 'medium',
      detail: `${action}: ${s.flushSummary.count} further attempts suppressed in 60s window`,
    });
  }
  if (s.log) await logUnprotectedAdmin(db, action, detail);
}
