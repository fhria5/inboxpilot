// Tool registry (Phase 3): the single source of truth for what the agent
// may execute. Every tool declares its name, description, input/output
// schemas, permission level, execution mode, timeout, and idempotency
// requirement. Only explicitly registered tools can execute — anything else
// (including anything Gemini outputs) is rejected before it runs.
// `gmail.send` is deliberately absent from this registry.
import { z } from 'zod';

export type PermissionLevel = 'read' | 'write' | 'external_write';
export type ToolExecutionMode = 'sandbox' | 'live' | 'both';
export type IdempotencyRequirement = 'required' | 'optional' | 'none';

export interface ToolDefinition {
  tool_name: string;
  description: string;
  input_schema: z.ZodType<Record<string, unknown>>;
  output_schema: z.ZodType<Record<string, unknown>>;
  permission_level: PermissionLevel;
  execution_mode: ToolExecutionMode;
  timeout_ms: number;
  idempotency_requirement: IdempotencyRequirement;
}

// ---- Shared field validators ------------------------------------------------
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;

export function isRealDatetime(value: string): boolean {
  if (!ISO_DATETIME_RE.test(value)) return false;
  // Round-trip check: reject impossible dates such as 2026-02-30.
  // Validate as a wall-clock datetime in UTC so the result does not depend
  // on the runtime's local timezone (Workers runs UTC; local shells vary —
  // parsing without a zone then comparing getUTC* rejected every valid
  // datetime under a non-UTC TZ such as Asia/Makassar).
  const [datePart, timePart] = value.split('T');
  const [y, m, day] = datePart.split('-').map(Number);
  const [hh, mm, ss = 0] = timePart.split(':').map(Number);
  const d = new Date(Date.UTC(y, m - 1, day, hh, mm, ss));
  return (
    d.getUTCFullYear() === y &&
    d.getUTCMonth() + 1 === m &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hh &&
    d.getUTCMinutes() === mm &&
    d.getUTCSeconds() === ss
  );
}

export function isValidTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const datetimeField = z
  .string()
  .refine(isRealDatetime, { message: 'not a real datetime (YYYY-MM-DDTHH:MM)' });
const timezoneField = z.string().refine(isValidTimezone, { message: 'not a valid IANA timezone' });
const emailField = z
  .string()
  .max(254)
  .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), { message: 'not a valid email address' });

const calendarEventShape = {
  id: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  start_datetime: z.string(),
  end_datetime: z.string(),
  timezone: z.string(),
  attendees: z.array(z.string()).optional(),
  external_event_id: z.string().nullable().optional(),
  idempotency_key: z.string().nullable().optional(),
};

const emailDraftShape = {
  id: z.string(),
  recipient: z.string(),
  subject: z.string(),
  body: z.string(),
  source_email_id: z.string().nullable().optional(),
  idempotency_key: z.string().nullable().optional(),
};

// Duration rule shared by every tool that takes a time range: end must be
// after start, and the span must be 1..1440 minutes.
function validRange(start: string, end: string): boolean {
  const s = new Date(start.length === 16 ? `${start}:00` : start).getTime();
  const e = new Date(end.length === 16 ? `${end}:00` : end).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
  const mins = (e - s) / 60000;
  return mins >= 1 && mins <= 1440;
}

const rangeSchema = z
  .object({
    start_datetime: datetimeField,
    end_datetime: datetimeField,
    timezone: timezoneField,
  })
  .refine((v) => validRange(v.start_datetime, v.end_datetime), {
    message: 'invalid duration: end must be after start and within 1..1440 minutes',
  });

const REGISTRY: Record<string, ToolDefinition> = {
  get_calendar_events: {
    tool_name: 'get_calendar_events',
    description: 'List calendar events in a time range (read-only).',
    input_schema: z.object({
      start_datetime: datetimeField.optional(),
      end_datetime: datetimeField.optional(),
      timezone: timezoneField.optional(),
    }),
    output_schema: z.object({ events: z.array(z.object(calendarEventShape)) }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
  check_availability: {
    tool_name: 'check_availability',
    description: 'Check whether a time slot is free (read-only).',
    input_schema: rangeSchema,
    output_schema: z.object({
      available: z.boolean(),
      overlapping: z.array(z.object(calendarEventShape)),
    }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
  detect_conflicts: {
    tool_name: 'detect_conflicts',
    description: 'Detect events overlapping a proposed time range (read-only).',
    input_schema: rangeSchema.extend({ exclude_event_id: z.string().optional() }),
    output_schema: z.object({ conflicts: z.array(z.object(calendarEventShape)) }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
  create_calendar_event: {
    tool_name: 'create_calendar_event',
    description: 'Create a calendar event. Rejected when it overlaps an existing event.',
    input_schema: rangeSchema.extend({
      title: z.string().min(1).max(500),
      description: z.string().max(2000).optional(),
      attendees: z.array(emailField).max(50).optional(),
      idempotency_key: z.string().max(128).optional(),
    }),
    output_schema: z.object({ event: z.object(calendarEventShape) }),
    permission_level: 'external_write',
    execution_mode: 'both',
    timeout_ms: 15_000,
    idempotency_requirement: 'required',
  },
  get_calendar_event: {
    tool_name: 'get_calendar_event',
    description: 'Retrieve one calendar event by its ID (read-only).',
    input_schema: z.object({ event_id: z.string().min(1).max(256) }),
    output_schema: z.object({ event: z.object(calendarEventShape).nullable() }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
  get_email: {
    tool_name: 'get_email',
    description: 'Retrieve one ingested/source email by its ID (read-only).',
    input_schema: z.object({ email_id: z.string().min(1).max(256) }),
    output_schema: z.object({
      email: z
        .object({
          id: z.string(),
          subject: z.string(),
          sender: z.string(),
          body: z.string(),
        })
        .nullable(),
    }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
  create_email_draft: {
    tool_name: 'create_email_draft',
    description: 'Create an email draft. Drafts only — never sends.',
    input_schema: z.object({
      recipient: emailField,
      subject: z.string().min(1).max(500),
      body: z.string().min(1).max(20_000),
      source_email_id: z.string().max(256).optional(),
      idempotency_key: z.string().max(128).optional(),
    }),
    output_schema: z.object({ draft: z.object(emailDraftShape) }),
    permission_level: 'external_write',
    execution_mode: 'both',
    timeout_ms: 15_000,
    idempotency_requirement: 'required',
  },
  get_email_draft: {
    tool_name: 'get_email_draft',
    description: 'Retrieve one email draft by its ID (read-only).',
    input_schema: z.object({ draft_id: z.string().min(1).max(256) }),
    output_schema: z.object({ draft: z.object(emailDraftShape).nullable() }),
    permission_level: 'read',
    execution_mode: 'both',
    timeout_ms: 10_000,
    idempotency_requirement: 'none',
  },
};

export function getToolDefinition(name: string): ToolDefinition | null {
  return REGISTRY[name] ?? null;
}

export function isRegisteredTool(name: string): boolean {
  return name in REGISTRY;
}

/** Public registry listing: safe to expose (no secrets, no handlers). */
export function listToolDefinitions(): Array<{
  tool_name: string;
  description: string;
  permission_level: PermissionLevel;
  execution_mode: ToolExecutionMode;
  timeout_ms: number;
  idempotency_requirement: IdempotencyRequirement;
}> {
  return Object.values(REGISTRY).map((d) => ({
    tool_name: d.tool_name,
    description: d.description,
    permission_level: d.permission_level,
    execution_mode: d.execution_mode,
    timeout_ms: d.timeout_ms,
    idempotency_requirement: d.idempotency_requirement,
  }));
}

// ---- Legacy Phase 1 / Phase 2 tool names -----------------------------------
// The Phase 1/2 planner emits dotted names. The execution manager resolves
// them to registry tools; the mapping itself is allowlisted and fixed here —
// nothing from a plan, an email, or Gemini can add a mapping.
export const LEGACY_TOOL_MAP: Record<string, string> = {
  'calendar.check_conflict': 'detect_conflicts',
  'calendar.create_event': 'create_calendar_event',
  'gmail.create_draft': 'create_email_draft',
};

export function resolveToolName(name: string): string | null {
  if (isRegisteredTool(name)) return name;
  const mapped = LEGACY_TOOL_MAP[name];
  return mapped && isRegisteredTool(mapped) ? mapped : null;
}

/** Validate raw args against the registry input schema. Returns the parsed
 *  args, or null with a human-readable reason. */
export function validateToolArgs(
  name: string,
  args: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  const def = getToolDefinition(name);
  if (!def) return { ok: false, reason: `unknown tool: ${name}` };
  const parsed = def.input_schema.safeParse(args ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      reason: `invalid args for ${name}: ${first?.path.join('.') || ''} ${first?.message || ''}`.trim(),
    };
  }
  return { ok: true, args: parsed.data as Record<string, unknown> };
}
