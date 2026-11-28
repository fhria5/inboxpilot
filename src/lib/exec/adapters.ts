// Execution adapters (Phase 3): sandbox (D1-backed, isolated from live
// Google accounts) and live (Google Calendar + Gmail via OAuth).
// The execution mode comes ONLY from server-side configuration
// (env.EXECUTION_MODE). Email content can never choose it.
import { nowIso } from '../db.ts';

export type ExecutionMode = 'sandbox' | 'live';

export function getExecutionMode(env: { EXECUTION_MODE?: string }): ExecutionMode {
  return env.EXECUTION_MODE === 'live' ? 'live' : 'sandbox';
}

export interface CalendarEventData {
  id: string;
  title: string;
  description: string | null;
  start_datetime: string;
  end_datetime: string;
  timezone: string;
  attendees: string[];
  external_event_id: string | null;
  idempotency_key: string | null;
}

export interface EmailDraftData {
  id: string;
  recipient: string;
  subject: string;
  body: string;
  source_email_id: string | null;
  idempotency_key: string | null;
}

export interface SourceEmailData {
  id: string;
  subject: string;
  sender: string;
  body: string;
}

export class ToolError extends Error {
  code: string;
  retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

export interface CalendarAdapter {
  listEvents(args: { start_datetime?: string; end_datetime?: string; timezone?: string }): Promise<CalendarEventData[]>;
  getEvent(eventId: string): Promise<CalendarEventData | null>;
  createEvent(args: {
    title: string;
    description?: string;
    start_datetime: string;
    end_datetime: string;
    timezone: string;
    attendees?: string[];
    idempotency_key?: string;
  }, taskId: string): Promise<{ event: CalendarEventData; created: boolean }>;
}

export interface GmailAdapter {
  getEmail(emailId: string): Promise<SourceEmailData | null>;
  createDraft(args: {
    recipient: string;
    subject: string;
    body: string;
    source_email_id?: string;
    idempotency_key?: string;
  }, taskId: string): Promise<{ draft: EmailDraftData; created: boolean }>;
  getDraft(draftId: string): Promise<EmailDraftData | null>;
}

export interface Adapters {
  mode: ExecutionMode;
  calendar: CalendarAdapter;
  gmail: GmailAdapter;
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function toMs(dt: string): number {
  return new Date(dt.length === 16 ? `${dt}:00` : dt).getTime();
}

function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return toMs(aStart) < toMs(bEnd) && toMs(bStart) < toMs(aEnd);
}

function rowToEvent(row: Record<string, unknown>): CalendarEventData {
  return {
    id: String(row.id),
    title: String(row.title),
    description: (row.description as string | null) ?? null,
    start_datetime: String(row.start_datetime),
    end_datetime: String(row.end_datetime),
    timezone: String(row.timezone),
    attendees: row.attendees_json ? JSON.parse(String(row.attendees_json)) : [],
    external_event_id: (row.external_event_id as string | null) ?? null,
    idempotency_key: (row.idempotency_key as string | null) ?? null,
  };
}

function rowToDraft(row: Record<string, unknown>): EmailDraftData {
  return {
    id: String(row.id),
    recipient: String(row.recipient),
    subject: String(row.subject),
    body: String(row.body),
    source_email_id: (row.source_email_id as string | null) ?? null,
    idempotency_key: (row.idempotency_key as string | null) ?? null,
  };
}

// ---- Sandbox adapters (D1) --------------------------------------------------
export function buildSandboxAdapters(db: D1Database): Adapters {
  const calendar: CalendarAdapter = {
    async listEvents(args) {
      const res = await db
        .prepare('SELECT * FROM sandbox_calendar_events ORDER BY start_datetime ASC')
        .bind()
        .all<Record<string, unknown>>();
      let events = (res.results ?? []).map(rowToEvent);
      if (args.start_datetime) events = events.filter((e) => toMs(e.end_datetime) > toMs(args.start_datetime as string));
      if (args.end_datetime) events = events.filter((e) => toMs(e.start_datetime) < toMs(args.end_datetime as string));
      return events;
    },
    async getEvent(eventId) {
      const row = await db
        .prepare('SELECT * FROM sandbox_calendar_events WHERE id = ?')
        .bind(eventId)
        .first<Record<string, unknown>>();
      return row ? rowToEvent(row) : null;
    },
    async createEvent(args, taskId) {
      if (args.idempotency_key) {
        const existing = await db
          .prepare('SELECT * FROM sandbox_calendar_events WHERE idempotency_key = ?')
          .bind(args.idempotency_key)
          .first<Record<string, unknown>>();
        if (existing) return { event: rowToEvent(existing), created: false };
      }
      const all = await calendar.listEvents({});
      const clash = all.find((e) => overlaps(args.start_datetime, args.end_datetime, e.start_datetime, e.end_datetime));
      if (clash) {
        throw new ToolError('conflict', `Overlaps existing event "${clash.title}" (${clash.start_datetime}–${clash.end_datetime}).`);
      }
      const id = newId('evt');
      const now = nowIso();
      await db
        .prepare(
          'INSERT INTO sandbox_calendar_events (id, task_id, title, description, start_datetime, end_datetime, timezone, attendees_json, external_event_id, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id, taskId, args.title, args.description ?? null, args.start_datetime, args.end_datetime,
          args.timezone, JSON.stringify(args.attendees ?? []), null, args.idempotency_key ?? null, now, now,
        )
        .run();
      const created = await calendar.getEvent(id);
      if (!created) throw new ToolError('upstream_error', 'Sandbox event insert did not persist.', true);
      return { event: created, created: true };
    },
  };

  const gmail: GmailAdapter = {
    async getEmail(emailId) {
      const taskRow = await db
        .prepare('SELECT * FROM tasks WHERE id = ?')
        .bind(emailId)
        .first<Record<string, unknown>>();
      if (taskRow) {
        return {
          id: String(taskRow.id),
          subject: String(taskRow.subject),
          sender: String(taskRow.sender),
          body: String(taskRow.body),
        };
      }
      const sample = await db
        .prepare('SELECT * FROM sandbox_emails WHERE id = ?')
        .bind(emailId)
        .first<Record<string, unknown>>();
      if (!sample) return null;
      return {
        id: String(sample.id),
        subject: String(sample.subject),
        sender: String(sample.sender),
        body: String(sample.body),
      };
    },
    async createDraft(args, taskId) {
      if (args.idempotency_key) {
        const existing = await db
          .prepare('SELECT * FROM sandbox_email_drafts WHERE idempotency_key = ?')
          .bind(args.idempotency_key)
          .first<Record<string, unknown>>();
        if (existing) return { draft: rowToDraft(existing), created: false };
      }
      const id = newId('draft');
      const now = nowIso();
      await db
        .prepare(
          'INSERT INTO sandbox_email_drafts (id, task_id, recipient, subject, body, source_email_id, idempotency_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, taskId, args.recipient, args.subject, args.body, args.source_email_id ?? null, args.idempotency_key ?? null, now, now)
        .run();
      const created = await gmail.getDraft(id);
      if (!created) throw new ToolError('upstream_error', 'Sandbox draft insert did not persist.', true);
      return { draft: created, created: true };
    },
    async getDraft(draftId) {
      const row = await db
        .prepare('SELECT * FROM sandbox_email_drafts WHERE id = ?')
        .bind(draftId)
        .first<Record<string, unknown>>();
      return row ? rowToDraft(row) : null;
    },
  };

  return { mode: 'sandbox', calendar, gmail };
}

// ---- Live adapters (Google APIs via OAuth) ----------------------------------
async function refreshAccessToken(env: {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}, db: D1Database): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('google_refresh_token')
    .first<{ value: string }>();
  if (!row?.value || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: row.value,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { access_token?: string };
  return data.access_token ?? null;
}

async function googleFetch(
  accessToken: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${accessToken}`);
  return fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
}

function toGoogleDatetime(dt: string): string {
  return dt.length === 16 ? `${dt}:00` : dt;
}

function googleEventToData(ev: Record<string, unknown>): CalendarEventData {
  const start = ev.start as { dateTime?: string; timeZone?: string } | undefined;
  const end = ev.end as { dateTime?: string; timeZone?: string } | undefined;
  return {
    id: String(ev.id),
    title: String(ev.summary ?? ''),
    description: (ev.description as string | null) ?? null,
    start_datetime: (start?.dateTime ?? '').slice(0, 16),
    end_datetime: (end?.dateTime ?? '').slice(0, 16),
    timezone: start?.timeZone ?? 'Asia/Makassar',
    attendees: Array.isArray(ev.attendees)
      ? (ev.attendees as Array<{ email?: string }>).map((a) => a.email ?? '').filter(Boolean)
      : [],
    external_event_id: String(ev.id),
    idempotency_key: null,
  };
}

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(raw: string): string {
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(normalized);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function buildLiveAdapters(
  env: { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string },
  db: D1Database,
): Promise<Adapters> {
  const accessToken = await refreshAccessToken(env, db);
  // No token: every call degrades to an honest dry-run (no side effect).
  const noToken = (): never => {
    throw new ToolError('dry_run', 'Live mode requires a connected Google account — no OAuth token.');
  };
  const calendar: CalendarAdapter = {
    async listEvents(args) {
      if (!accessToken) noToken();
      const params = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime' });
      if (args.start_datetime) params.set('timeMin', `${toGoogleDatetime(args.start_datetime)}+07:00`);
      if (args.end_datetime) params.set('timeMax', `${toGoogleDatetime(args.end_datetime)}+07:00`);
      const res = await googleFetch(accessToken as string, `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, { method: 'GET' }, 10_000);
      if (!res.ok) throw new ToolError('upstream_error', `Calendar list failed: HTTP ${res.status}`, res.status >= 500);
      const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
      return (data.items ?? []).map(googleEventToData);
    },
    async getEvent(eventId) {
      if (!accessToken) noToken();
      const res = await googleFetch(accessToken as string, `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, { method: 'GET' }, 10_000);
      if (res.status === 404) return null;
      if (!res.ok) throw new ToolError('upstream_error', `Calendar get failed: HTTP ${res.status}`, res.status >= 500);
      return googleEventToData((await res.json()) as Record<string, unknown>);
    },
    async createEvent(args) {
      if (!accessToken) noToken();
      const overlapping = await calendar.listEvents({ start_datetime: args.start_datetime, end_datetime: args.end_datetime });
      const clash = overlapping.find((e) => overlaps(args.start_datetime, args.end_datetime, e.start_datetime, e.end_datetime));
      if (clash) throw new ToolError('conflict', `Overlaps existing event "${clash.title}" (${clash.start_datetime}–${clash.end_datetime}).`);
      const res = await googleFetch(accessToken as string, 'https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: args.title,
          description: args.description ?? '',
          start: { dateTime: toGoogleDatetime(args.start_datetime), timeZone: args.timezone },
          end: { dateTime: toGoogleDatetime(args.end_datetime), timeZone: args.timezone },
          attendees: (args.attendees ?? []).map((email) => ({ email })),
        }),
      }, 15_000);
      if (!res.ok) throw new ToolError('upstream_error', `Calendar create failed: HTTP ${res.status}`, res.status >= 500);
      const created = googleEventToData((await res.json()) as Record<string, unknown>);
      return { event: created, created: true };
    },
  };

  const gmail: GmailAdapter = {
    async getEmail(emailId) {
      // Live mode still reads only emails the agent itself ingested (D1
      // tasks). It never reads the live mailbox, and never touches the
      // sandbox sample store (isolation).
      const taskRow = await db
        .prepare('SELECT * FROM tasks WHERE id = ?')
        .bind(emailId)
        .first<Record<string, unknown>>();
      if (!taskRow) return null;
      return {
        id: String(taskRow.id),
        subject: String(taskRow.subject),
        sender: String(taskRow.sender),
        body: String(taskRow.body),
      };
    },
    async createDraft(args) {
      if (!accessToken) noToken();
      const raw = b64urlEncode(
        `To: ${args.recipient}\r\nSubject: ${args.subject}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${args.body}`,
      );
      const res = await googleFetch(accessToken as string, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { raw } }),
      }, 15_000);
      if (!res.ok) throw new ToolError('upstream_error', `Gmail draft create failed: HTTP ${res.status}`, res.status >= 500);
      const data = (await res.json()) as { id?: string };
      const draft = await gmail.getDraft(String(data.id ?? ''));
      if (!draft) throw new ToolError('upstream_error', 'Gmail draft created but could not be read back.', true);
      return { draft, created: true };
    },
    async getDraft(draftId) {
      if (!accessToken) noToken();
      const res = await googleFetch(accessToken as string, `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`, { method: 'GET' }, 10_000);
      if (res.status === 404) return null;
      if (!res.ok) throw new ToolError('upstream_error', `Gmail draft get failed: HTTP ${res.status}`, res.status >= 500);
      const data = (await res.json()) as {
        id?: string;
        message?: {
          payload?: {
            headers?: Array<{ name?: string; value?: string }>;
            body?: { data?: string };
            parts?: Array<{ body?: { data?: string } }>;
          };
        };
      };
      const headers = data.message?.payload?.headers ?? [];
      const getHeader = (name: string) =>
        headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
      const part = data.message?.payload?.parts?.[0]?.body?.data ?? data.message?.payload?.body?.data ?? '';
      return {
        id: String(data.id ?? draftId),
        recipient: getHeader('To'),
        subject: getHeader('Subject'),
        body: part ? b64urlDecode(part) : '',
        source_email_id: null,
        idempotency_key: null,
      };
    },
  };

  return { mode: 'live', calendar, gmail };
}
