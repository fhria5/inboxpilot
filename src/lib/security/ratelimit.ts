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

// Auth-failure log sampling (Phase 5.3, B2). Throttles the *logging* of
// failed admin calls, never the 401: the gate still refuses every bad
// request, but an unauthenticated flood can no longer turn each request
// into a D1 write (quota-exhaustion DoS via security_events). First N
// failures per IP+action per minute are logged in full; further failures
// are counted, and exactly one summary row is written when the window
// rolls over, so the audit signal is preserved without the write flood.
// In-memory only, per isolate — same approximation as the ingest limiter.
// IPs are used as sampling keys only and are never persisted.
export interface AuthFailureSample {
  /** True when this failure should be written as an individual event. */
  log: boolean;
  /** True when a suppressed burst just ended: write one summary event. */
  flushSummary?: { count: number };
}

export function createAuthFailureSampler(opts: {
  perIpPerMinute?: number; // default 5: first 5 failures/IP/action/minute logged individually
  globalPerMinute?: number; // default 600: global cap on logged events/minute/isolate
  windowMs?: number; // default 60_000
} = {}) {
  const perIp = new Map<string, { count: number; suppressed: number; windowStart: number }>();
  let globalCount = 0;
  let globalWindowStart = 0;
  const perIpMax = opts.perIpPerMinute ?? 5;
  const globalMax = opts.globalPerMinute ?? 600;
  const windowMs = opts.windowMs ?? 60_000;
  return {
    check(key: string, now = Date.now()): AuthFailureSample {
      if (now - globalWindowStart >= windowMs) {
        globalWindowStart = now;
        globalCount = 0;
      }
      const b = perIp.get(key);
      if (!b || now - b.windowStart >= windowMs) {
        // Window rolled over: if the previous window suppressed failures,
        // emit exactly one summary event so the signal is not lost.
        const summary = b && b.suppressed > 0 ? { count: b.suppressed } : undefined;
        perIp.set(key, { count: 1, suppressed: 0, windowStart: now });
        if (globalCount >= globalMax) return { log: false, flushSummary: summary };
        globalCount += 1;
        return { log: true, flushSummary: summary };
      }
      if (b.count < perIpMax && globalCount < globalMax) {
        b.count += 1;
        globalCount += 1;
        return { log: true };
      }
      b.suppressed += 1;
      return { log: false };
    },
    reset(): void {
      perIp.clear();
      globalCount = 0;
      globalWindowStart = 0;
    },
  };
}

export const authFailureSampler = createAuthFailureSampler();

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
