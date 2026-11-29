// OAuth security helpers — Phase 6.0 (B1 fix, CWE-352).
//
// One secret per flow: the state cookie holds the raw random state; D1
// stores only its SHA-256 hash. The cookie IS the browser binding: a
// callback must present the same state in the URL param AND the cookie,
// and its hash must match the stored row. No raw state, code, verifier
// or token is ever logged (audit details are sanitized by redactSecrets
// in lib/db.ts, and these helpers never put secrets in returned values
// that reach a response).
//
// PKCE: the verifier travels in its own HttpOnly cookie
// (__Host-ip_oauth_verifier) and is never persisted to D1. The callback
// fails closed when the verifier cookie is missing.
import { safeEqual } from './admin.ts';

export const OAUTH_PURPOSE = 'google_connect';
export const OAUTH_STATE_TTL_SECONDS = 600;
export const OAUTH_STATE_COOKIE = '__Host-ip_oauth_state';
export const OAUTH_VERIFIER_COOKIE = '__Host-ip_oauth_verifier';
export const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.events',
];
export const OAUTH_PRODUCTION_ORIGIN = 'https://inboxpilot.fahriannor07.workers.dev';

/** Cryptographically random base64url string (no padding). Default 32
 *  bytes = 256 bits. Never use Math.random() for this. */
export function randomBase64Url(bytes = 32): string {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = '';
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): Promise<string> {
  return sha256Base64Url(verifier);
}

/** Parse a Cookie header into a name -> value map. Malformed pairs are
 *  skipped, never thrown. */
export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Lax; Path=/';

/** Serialize a Set-Cookie value. __Host- names require Secure + Path=/
 *  + no Domain — all satisfied here by construction. */
export function oauthCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${encodeURIComponent(value)}; ${COOKIE_ATTRS}; Max-Age=${maxAgeSeconds}`;
}

export function clearOAuthCookie(name: string): string {
  return `${name}=; ${COOKIE_ATTRS}; Max-Age=0`;
}

/** Is this request origin an allowed OAuth redirect origin? Default
 *  allowlist: the production Worker origin + http://localhost (any port,
 *  for wrangler dev). Tests and previews may extend it with the
 *  OAUTH_ALLOWED_ORIGINS env var (comma-separated exact origins).
 *  Anything else (including a forged Host) is rejected. */
export function allowedOAuthOrigin(origin: string, extraOrigins?: string): boolean {
  const allowed = new Set<string>([OAUTH_PRODUCTION_ORIGIN]);
  for (const o of (extraOrigins ?? '').split(',')) {
    const t = o.trim();
    if (t) allowed.add(t);
  }
  if (allowed.has(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
  } catch {
    return false;
  }
  return false;
}

export interface OAuthStateRow {
  state_hash: string;
  purpose: string;
  expires_at: number;
  created_at: number;
  consumed_at: number | null;
}

/** Create a state transaction in D1 and return the RAW state (for the
 *  cookie + Google redirect). Only the hash is stored. */
export async function createOAuthState(
  db: D1Database,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<{ state: string; stateHash: string }> {
  const state = randomBase64Url(32);
  const stateHash = await sha256Hex(state);
  await db
    .prepare(
      'INSERT INTO oauth_states (state_hash, purpose, expires_at, created_at, consumed_at) VALUES (?, ?, ?, ?, NULL)',
    )
    .bind(stateHash, OAUTH_PURPOSE, nowSec + OAUTH_STATE_TTL_SECONDS, nowSec)
    .run();
  return { state, stateHash };
}

export type ConsumeResult =
  | { consumed: true }
  | { consumed: false; reason: 'unknown' | 'wrong_purpose' | 'expired' | 'replayed' };

/** Atomically consume a state transaction. The SELECT exists only to
 *  give precise rejection reasons; the DECISION rests on the conditional
 *  UPDATE (consumed_at IS NULL AND expires_at > now) and its changes
 *  count — two concurrent callbacks with the same state cannot both
 *  get changes === 1. */
export async function consumeOAuthState(
  db: D1Database,
  stateHash: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<ConsumeResult> {
  const row = await db
    .prepare('SELECT state_hash, purpose, expires_at, created_at, consumed_at FROM oauth_states WHERE state_hash = ?')
    .bind(stateHash)
    .first<OAuthStateRow>();
  if (!row) return { consumed: false, reason: 'unknown' };
  if (row.purpose !== OAUTH_PURPOSE) return { consumed: false, reason: 'wrong_purpose' };
  if (row.consumed_at !== null && row.consumed_at !== undefined) return { consumed: false, reason: 'replayed' };
  if (row.expires_at <= nowSec) return { consumed: false, reason: 'expired' };
  const res = await db
    .prepare(
      'UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?',
    )
    .bind(nowSec, stateHash, nowSec)
    .run();
  if ((res.meta?.changes ?? 0) !== 1) return { consumed: false, reason: 'replayed' };
  return { consumed: true };
}

/** Is a Google refresh token stored? Reports existence only — never the
 *  token value. */
export async function getGoogleConnectionStatus(db: D1Database): Promise<{ connected: boolean }> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('google_refresh_token')
    .first<{ value: string }>();
  return { connected: typeof row?.value === 'string' && row.value.length > 0 };
}

/** Best-effort bounded cleanup of long-expired state rows (older than
 *  one hour past expiry, max 50 per call). Runs during OAuth start.
 *  Never throws: a cleanup failure must not fail the OAuth flow. */
export async function cleanupExpiredOAuthStates(
  db: D1Database,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<number> {
  try {
    const rows = await db
      .prepare('SELECT state_hash FROM oauth_states WHERE expires_at < ? ORDER BY expires_at ASC LIMIT ?')
      .bind(nowSec - 3600, 50)
      .all<{ state_hash: string }>();
    let deleted = 0;
    for (const r of rows.results ?? []) {
      const res = await db
        .prepare('DELETE FROM oauth_states WHERE state_hash = ?')
        .bind(r.state_hash)
        .run();
      deleted += res.meta?.changes ?? 0;
    }
    return deleted;
  } catch {
    return 0;
  }
}

/** Constant-time comparison for state values (reuses the admin helper so
 *  there is exactly one comparison primitive in the codebase). */
export function statesMatch(a: string, b: string): boolean {
  return safeEqual(a, b);
}
