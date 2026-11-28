// Retry and timeout policy (Phase 4). Only transient failures are retried:
// timeouts, upstream 5xx errors, and rate limits. Everything else is
// terminal: validation failures, permission/policy denials, conflicts,
// not-found, unknown tools, and dry-run mode. Unknown error codes fail
// closed (no retry) unless the message shows a transport failure.
// Retries use exponential backoff with jitter and are capped by an overall
// execution deadline (25 s default), so a retry storm can never run forever.
export type RetryClass = 'retryable' | 'terminal';

export const RETRYABLE_CODES = new Set(['timeout', 'upstream_error', 'rate_limited']);
export const TERMINAL_CODES = new Set([
  'validation_failed',
  'permission_denied',
  'policy_denied',
  'conflict',
  'not_found',
  'unknown_tool',
  'dry_run',
  'invalid_input',
]);

export const MAX_ATTEMPTS_DEFAULT = 3; // initial attempt + 2 retries
export const MAX_OVERALL_MS_DEFAULT = 25_000;
export const BACKOFF_BASE_MS = 100;
export const BACKOFF_MAX_MS = 2_000;

export function classifyRetry(code: string, message?: string): { retryable: boolean; reason: string } {
  if (RETRYABLE_CODES.has(code)) return { retryable: true, reason: `transient failure: ${code}` };
  if (TERMINAL_CODES.has(code)) return { retryable: false, reason: `terminal failure: ${code}` };
  // Unknown code: fail closed, unless the message is clearly a transport
  // failure (fetch/network/reset) — then it is transient.
  if (message && /fetch failed|network error|ECONNRESET|ETIMEDOUT|socket hang up|connection (reset|refused|timed out)/i.test(message)) {
    return { retryable: true, reason: 'transport failure (unknown code)' };
  }
  return { retryable: false, reason: `unknown error code: ${code}` };
}

export function backoffDelayMs(
  attempt: number,
  baseMs = BACKOFF_BASE_MS,
  maxMs = BACKOFF_MAX_MS,
  random: () => number = Math.random,
): number {
  const exp = baseMs * 2 ** (attempt - 1);
  const jitter = Math.floor(random() * baseMs * 0.5);
  return Math.min(maxMs, exp + jitter);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
