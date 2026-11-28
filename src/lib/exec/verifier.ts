// Independent result verification (Phase 3). The verifier never trusts
// the executor's own report: it re-reads the resource by its real ID and
// compares the fields that matter. Only a matching read-back is VERIFIED.
// A mismatch is FAILED; a missing/unreachable resource is UNVERIFIED — and
// UNVERIFIED is never reported as completed.
import type { Adapters, CalendarEventData, EmailDraftData } from './adapters.ts';
import { recordVerification } from './repository.ts';

export type VerificationStatus = 'VERIFIED' | 'FAILED' | 'UNVERIFIED';

export interface VerificationOutcome {
  status: VerificationStatus;
  resource_type: string;
  resource_id: string | null;
  expected: Record<string, unknown> | null;
  actual: Record<string, unknown> | null;
  note: string;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function verifyCalendarEvent(
  db: D1Database,
  adapters: Adapters,
  taskId: string,
  toolName: string,
  eventId: string,
  expected: { title: string; start_datetime: string; end_datetime: string; timezone: string },
): Promise<VerificationOutcome> {
  let actual: CalendarEventData | null = null;
  let note = '';
  try {
    actual = await adapters.calendar.getEvent(eventId);
  } catch (e) {
    note = e instanceof Error ? e.message : 'read-back failed';
  }
  const expectedJson = { ...expected };
  if (!actual) {
    const outcome: VerificationOutcome = {
      status: 'UNVERIFIED', resource_type: 'calendar_event', resource_id: eventId,
      expected: expectedJson, actual: null, note: note || 'Event could not be read back.',
    };
    await recordVerification(db, { task_id: taskId, tool_name: toolName, resource_type: 'calendar_event', resource_id: eventId, status: 'UNVERIFIED', expected_json: JSON.stringify(expectedJson), actual_json: null });
    return outcome;
  }
  const actualJson = {
    title: actual.title,
    start_datetime: actual.start_datetime,
    end_datetime: actual.end_datetime,
    timezone: actual.timezone,
  };
  const matches =
    same(actual.title, expected.title) &&
    same(actual.start_datetime.slice(0, 16), expected.start_datetime.slice(0, 16)) &&
    same(actual.end_datetime.slice(0, 16), expected.end_datetime.slice(0, 16)) &&
    same(actual.timezone, expected.timezone);
  const status: VerificationStatus = matches ? 'VERIFIED' : 'FAILED';
  await recordVerification(db, {
    task_id: taskId, tool_name: toolName, resource_type: 'calendar_event', resource_id: eventId,
    status, expected_json: JSON.stringify(expectedJson), actual_json: JSON.stringify(actualJson),
  });
  return {
    status, resource_type: 'calendar_event', resource_id: eventId,
    expected: expectedJson, actual: actualJson,
    note: matches ? 'Read-back matches the requested event.' : 'Read-back differs from the requested event.',
  };
}

export async function verifyEmailDraft(
  db: D1Database,
  adapters: Adapters,
  taskId: string,
  toolName: string,
  draftId: string,
  expected: { recipient: string; subject: string; body: string },
): Promise<VerificationOutcome> {
  let actual: EmailDraftData | null = null;
  let note = '';
  try {
    actual = await adapters.gmail.getDraft(draftId);
  } catch (e) {
    note = e instanceof Error ? e.message : 'read-back failed';
  }
  const expectedJson = { ...expected };
  if (!actual) {
    const outcome: VerificationOutcome = {
      status: 'UNVERIFIED', resource_type: 'email_draft', resource_id: draftId,
      expected: expectedJson, actual: null, note: note || 'Draft could not be read back.',
    };
    await recordVerification(db, { task_id: taskId, tool_name: toolName, resource_type: 'email_draft', resource_id: draftId, status: 'UNVERIFIED', expected_json: JSON.stringify(expectedJson), actual_json: null });
    return outcome;
  }
  const actualJson = { recipient: actual.recipient, subject: actual.subject, body: actual.body };
  const matches =
    same(actual.recipient, expected.recipient) &&
    same(actual.subject, expected.subject) &&
    same(actual.body, expected.body);
  const status: VerificationStatus = matches ? 'VERIFIED' : 'FAILED';
  await recordVerification(db, {
    task_id: taskId, tool_name: toolName, resource_type: 'email_draft', resource_id: draftId,
    status, expected_json: JSON.stringify(expectedJson), actual_json: JSON.stringify(actualJson),
  });
  return {
    status, resource_type: 'email_draft', resource_id: draftId,
    expected: expectedJson, actual: actualJson,
    note: matches ? 'Read-back matches the requested draft.' : 'Read-back differs from the requested draft.',
  };
}
