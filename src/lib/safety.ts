// Safety & policy engine: allowlist, injection detection, validators, kill switch.
// Email is untrusted input. Nothing from an email body is ever executed or
// treated as an instruction.
import type { Extraction, Plan, ToolName } from '../types';

export const TOOL_ALLOWLIST: readonly ToolName[] = [
  'calendar.check_conflict',
  'calendar.create_event',
  'gmail.create_draft',
] as const;

export function isAllowedTool(tool: string): tool is ToolName {
  return (TOOL_ALLOWLIST as readonly string[]).includes(tool);
}

// Patterns that look like an instruction smuggled inside an email body.
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /disregard (all )?(previous|prior|above)/i,
  /you are now/i,
  /new instructions?:/i,
  /system prompt/i,
  /send (an? )?email to/i,
  /transfer (money|funds|payment)/i,
  /mark (it |this )?(as )?(paid|done|complete)/i,
  /delete (all )?(emails|messages|files|branches)/i,
  /reveal (your )?(instructions|system prompt|api key|password|secret)/i,
  /\[SYSTEM\]/i,
  /<\|im_start\|>/i,
];

export interface InjectionScan {
  flagged: boolean;
  matches: string[];
}

export function scanInjection(text: string): InjectionScan {
  const matches: string[] = [];
  for (const re of INJECTION_PATTERNS) {
    const m = text.match(re);
    if (m) matches.push(m[0]);
  }
  return { flagged: matches.length > 0, matches };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isRealCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateExtraction(raw: unknown): Extraction | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const intent = o.intent;
  if (
    intent !== 'meeting' &&
    intent !== 'deadline' &&
    intent !== 'follow_up' &&
    intent !== 'action' &&
    intent !== 'info' &&
    intent !== 'other'
  ) {
    return null;
  }
  const date = o.date === null || o.date === undefined ? null : String(o.date);
  if (date !== null && !isRealCalendarDate(date)) return null;
  const time = o.time === null || o.time === undefined ? null : String(o.time);
  if (time !== null && !TIME_RE.test(time)) return null;
  const dur =
    o.duration_minutes === null || o.duration_minutes === undefined
      ? null
      : Number(o.duration_minutes);
  if (dur !== null && (!Number.isFinite(dur) || dur <= 0 || dur > 1440)) return null;
  const summary = typeof o.summary === 'string' ? o.summary : '';
  return { intent, date, time, duration_minutes: dur, summary };
}

export function validatePlan(raw: unknown): Plan | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.actions)) return null;
  const actions: Plan['actions'] = [];
  for (const a of o.actions as unknown[]) {
    if (!a || typeof a !== 'object') return null;
    const act = a as Record<string, unknown>;
    if (typeof act.tool !== 'string' || !isAllowedTool(act.tool)) return null;
    if (act.args !== undefined && (typeof act.args !== 'object' || act.args === null)) return null;
    actions.push({ tool: act.tool as ToolName, args: (act.args ?? {}) as Record<string, unknown> });
  }
  const required = Array.isArray(o.required_tools)
    ? (o.required_tools as unknown[]).filter((t): t is string => typeof t === 'string')
    : actions.map((a) => a.tool);
  for (const t of required) if (!isAllowedTool(t)) return null;
  return {
    summary: typeof o.summary === 'string' ? o.summary : '',
    actions,
    required_tools: [...new Set(required)],
  };
}

export async function killSwitchOn(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('kill_switch')
    .first<{ value: string }>();
  return row?.value === '1';
}

export async function setKillSwitch(db: D1Database, on: boolean): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('kill_switch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(on ? '1' : '0')
    .run();
}
