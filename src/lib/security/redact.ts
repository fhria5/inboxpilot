// Secret redaction (Phase 4): never let API keys, OAuth tokens, passwords or
// other credentials reach logs, audit records, or API responses.
// Patterns cover the secrets this system actually handles: Gemini keys
// (AIza...), Google OAuth client secrets (GOCSPX-...), Google refresh tokens
// (1//...), access tokens (ya29....), generic sk- keys, Bearer tokens, and
// named key=value assignments. Anything not matched is left untouched so
// normal identifiers (task ids, event ids, draft ids) stay readable.
const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // Named key=value assignments first, so a value is replaced once (a
  // later specific-token pattern must not rewrite the [REDACTED] marker).
  {
    re: /(api[_-]?key|client[_-]?secret|refresh[_-]?token|access[_-]?token|password|passwd|pwd|client[_-]?id|token)\s*[:=]\s*['"]?[^\s'";,}]+/gi,
    replacement: '$1=[REDACTED]',
  },
  { re: /GOCSPX-[A-Za-z0-9_-]+/g, replacement: '[REDACTED:client-secret]' },
  { re: /AIza[0-9A-Za-z_-]{10,}/g, replacement: '[REDACTED:api-key]' },
  { re: /sk-[A-Za-z0-9]{8,}/g, replacement: '[REDACTED:api-key]' },
  { re: /ya29\.[A-Za-z0-9_-]+/g, replacement: '[REDACTED:access-token]' },
  { re: /1\/\/[A-Za-z0-9_-]+/g, replacement: '[REDACTED:refresh-token]' },
  { re: /Bearer\s+[A-Za-z0-9._~-]+/g, replacement: 'Bearer [REDACTED]' },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function truncate(text: string, max = 500): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}
