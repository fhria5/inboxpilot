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

/** Sampled variants (Phase 5.3, B2, durable): bound the D1 writes from
 *  failed admin calls so a flood cannot exhaust the platform quotas.
 *  The gate is the D1 table itself, not in-memory state — Worker isolates
 *  do not reliably persist between requests on the live edge, so an
 *  in-memory sampler cannot bound production writes (verified live
 *  29 Nov 2026: a 20-request burst wrote 20 rows). Rule: the first
 *  failure of each action in a 10-minute window logs; later failures
 *  of the same action in the window are suppressed (worst case across
 *  all 23 gated endpoints: ~2 rows per 10 minutes, ~330 rows/day).
 *  The 401 itself is untouched — only the logging is sampled. The IP
 *  is never persisted. On a logging-lookup error we log (fail-open for
 *  the audit signal; if D1 is down the insert fails anyway, so this
 *  cannot amplify a flood). */
const AUTH_FAILURE_LOG_WINDOW_MS = 10 * 60_000;

async function hasRecentAuthLog(db: D1Database, eventType: string, action: string): Promise<boolean> {
  try {
    const rows = (
      await db
        .prepare('SELECT detail, created_at FROM security_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 50')
        .bind(eventType)
        .all<{ detail: string; created_at: string }>()
    ).results ?? [];
    const now = Date.now();
    // The row belongs to this action iff the detail starts with the action
    // followed by ': ' (auth_failure) or ' ' (admin_unprotected). The
    // trailing separator matters: 'kill-switch' must not match a
    // 'kill-switch:read' row.
    return rows.some(
      (r) =>
        (r.detail?.startsWith(`${action}: `) || r.detail?.startsWith(`${action} `)) &&
        now - Date.parse(r.created_at) < AUTH_FAILURE_LOG_WINDOW_MS,
    );
  } catch {
    return false;
  }
}

export async function logAuthFailureSampled(
  db: D1Database,
  _ip: string,
  action: string,
  detail = '',
): Promise<void> {
  if (await hasRecentAuthLog(db, 'auth_failure', action)) return;
  await logAuthFailure(db, action, detail);
}

export async function logUnprotectedAdminSampled(
  db: D1Database,
  _ip: string,
  action: string,
  detail = '',
): Promise<void> {
  if (await hasRecentAuthLog(db, 'admin_unprotected', action)) return;
  await logUnprotectedAdmin(db, action, detail);
}
