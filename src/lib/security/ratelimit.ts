// Ingest rate limiting + request-size guard (Phase 1, G-07).
// In-memory fixed-window limiter: Workers isolates are short-lived, so this
// is approximate per-isolate protection, not a distributed quota — enough to
// stop a single client from flooding ingest, and it is deterministic and
// unit-testable. The route returns 429 with Retry-After when the window is
// exhausted, and 413 when the body exceeds the cap, before any parsing or
// storage happens.

export const INGEST_MAX_BODY_BYTES = 64 * 1024;
export const INGEST_RATE_LIMIT_MAX = 30;
export const INGEST_RATE_LIMIT_WINDOW_MS = 60_000;

export function clientIp(req: Request): string {
  const cf = req.headers.get('CF-Connecting-IP');
  if (cf) return cf.trim();
  const xff = req.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0]?.trim() || 'unknown';
  return 'unknown';
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, { count: number; windowStart: number }>();
  return {
    check(key: string, now = Date.now()): RateLimitResult {
      const bucket = buckets.get(key);
      if (!bucket || now - bucket.windowStart >= windowMs) {
        buckets.set(key, { count: 1, windowStart: now });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (bucket.count < maxRequests) {
        bucket.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart + windowMs - now) / 1000)),
      };
    },
    reset(): void {
      buckets.clear();
    },
  };
}

export const ingestRateLimiter = createRateLimiter(INGEST_RATE_LIMIT_MAX, INGEST_RATE_LIMIT_WINDOW_MS);

// Phase 6.0: OAuth start/callback rate limit (10/min per IP). Same
// per-isolate approximation as ingest — enough to stop a single client
// from flooding start (D1 state-row spam) or callback (audit writes).
// A human completes at most one flow per minute, so 10 is generous.
export const OAUTH_RATE_LIMIT_MAX = 10;
export const OAUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const oauthRateLimiter = createRateLimiter(OAUTH_RATE_LIMIT_MAX, OAUTH_RATE_LIMIT_WINDOW_MS);

export type LimitedJson =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; reason: 'too_large' | 'invalid_json' };

/** Read a JSON request body with a hard size cap, enforced BEFORE parsing:
 *  oversized bodies are rejected with 413 and never parsed. An empty body
 *  behaves like the old reader ({}), so the required-fields error still
 *  surfaces downstream. */
export async function readJsonLimited(req: Request, maxBytes: number): Promise<LimitedJson> {
  const raw = await req.text();
  if (raw.trim() === '') return { ok: true, body: {} };
  if (new TextEncoder().encode(raw).length > maxBytes) return { ok: false, reason: 'too_large' };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_json' };
    }
    return { ok: true, body: parsed };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}
