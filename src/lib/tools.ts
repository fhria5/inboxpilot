// Controlled tool executor + independent verifier.
// Tools run dry-run whenever there is no Google OAuth token. The verifier
// reports dry-run as "not verified" — never as "completed".
import type { Plan, ToolResult } from '../types';
import { isAllowedTool } from './safety.ts';

export interface GoogleTokens {
  access_token: string | null;
  refresh_token: string | null;
}

export async function loadGoogleTokens(db: D1Database): Promise<GoogleTokens> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('google_refresh_token')
    .first<{ value: string }>();
  return { access_token: null, refresh_token: row?.value ?? null };
}

export async function executePlan(
  db: D1Database,
  plan: Plan,
): Promise<{ results: ToolResult[]; dryRun: boolean }> {
  const tokens = await loadGoogleTokens(db);
  const dryRun = !tokens.refresh_token;
  const results: ToolResult[] = [];
  for (const action of plan.actions) {
    if (!isAllowedTool(action.tool)) {
      results.push({
        tool: action.tool,
        status: 'blocked',
        detail: 'Tool not in allowlist — refused.',
        verified: false,
      });
      continue;
    }
    if (dryRun) {
      results.push({
        tool: action.tool,
        status: 'dry_run',
        detail: `Dry-run: ${action.tool} would run with ${JSON.stringify(action.args)} — no Google token connected.`,
        verified: false,
      });
      continue;
    }
    // With a token connected, real Google API calls belong here. This build
    // deliberately keeps the dry-run path only: the MVP never silently
    // performs a side effect it cannot verify afterwards.
    results.push({
      tool: action.tool,
      status: 'dry_run',
      detail: 'Google token present but live execution is not wired in this build — dry-run only.',
      verified: false,
    });
  }
  return { results, dryRun };
}

export interface Verification {
  verified: boolean;
  status: 'not_verified' | 'verified' | 'failed';
  checked: string[];
  note: string;
}

export function verifyExecution(results: ToolResult[]): Verification {
  const checked = results.map((r) => `${r.tool}:${r.status}`);
  const allVerified = results.length > 0 && results.every((r) => r.verified);
  if (results.some((r) => r.status === 'dry_run')) {
    return {
      verified: false,
      status: 'not_verified',
      checked,
      note: 'Dry-run only — no real side effect was performed, so nothing is verified as completed.',
    };
  }
  if (allVerified) {
    return { verified: true, status: 'verified', checked, note: 'All side effects verified.' };
  }
  return {
    verified: false,
    status: 'failed',
    checked,
    note: 'Some actions did not verify.',
  };
}
