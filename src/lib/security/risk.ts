// Action Risk Preview — Feature 6.1 (deterministic, read-only).
//
// Pure functions: no D1, no fetch, no execution. The endpoint in
// src/index.ts supplies the task, plan, extraction and the (read-only)
// conflict list; this module only classifies and assembles the preview.
// Nothing here can execute an action, create an approval, or change a
// task. Risk levels come from fixed rules over the registry tool set —
// never from AI reasoning, and never invented: missing data is reported
// as Unknown / Not assessed, never filled in with plausible text.
//
// The preview reuses the exact materialization the executor uses
// (materializeStructuredPlan / normalizeLegacyPlan), so what the panel
// shows is what execution would do — no drift between preview and run.
import { APPROVAL_TTL_SECONDS } from './approval.ts';
import { materializeStructuredPlan, normalizeLegacyPlan } from '../exec/manager.ts';
import type { StructuredPlan } from '../agent/schemas.ts';
import type { Plan } from '../../types.ts';

export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown';
export type ReversibilityKind = 'reversible' | 'manual' | 'not_applicable' | 'irreversible' | 'unknown';

/** Registry tool name -> plan tool name (the names the operator sees). */
const REGISTRY_TO_PLAN: Record<string, string> = {
  detect_conflicts: 'calendar.check_conflict',
  create_calendar_event: 'calendar.create_event',
  create_email_draft: 'gmail.create_draft',
};

export function planToolName(registryTool: string): string {
  return REGISTRY_TO_PLAN[registryTool] ?? registryTool;
}

/** Deterministic risk rule, from the registry's permission levels:
 *  read-only -> LOW; external write -> MEDIUM; anything unrecognized ->
 *  HIGH (fail-closed: an unknown tool must never read as safe). */
export function classifyToolRisk(planTool: string): RiskLevel {
  switch (planTool) {
    case 'calendar.check_conflict':
      return 'low';
    case 'calendar.create_event':
    case 'gmail.create_draft':
      return 'medium';
    default:
      return 'high';
  }
}

export function reversibilityFor(planTool: string): { kind: ReversibilityKind; note: string } {
  switch (planTool) {
    case 'calendar.check_conflict':
      return { kind: 'not_applicable', note: 'Read-only — nothing is changed, nothing to reverse.' };
    case 'calendar.create_event':
      return {
        kind: 'manual',
        note: 'The event can be deleted in Google Calendar by the operator. InboxPilot has no delete tool.',
      };
    case 'gmail.create_draft':
      return {
        kind: 'manual',
        note: 'The draft can be deleted in Gmail. It is never sent automatically.',
      };
    default:
      return { kind: 'unknown', note: 'Unknown tool — reversibility not assessed.' };
  }
}

export interface RiskAction {
  tool: string;
  label: string;
  target: string;
  changes: string;
  risk: RiskLevel;
  reversibility: ReversibilityKind;
  reversibility_note: string;
  /** True when computed from the stored plan + extraction (verified
   *  facts). False only for the Unknown fallback entries. */
  verified: boolean;
}

export interface RiskConflict {
  title: string;
  start_datetime: string;
  end_datetime: string;
}

export interface RiskPreview {
  task_id: string;
  plan_summary: string | null;
  actions: RiskAction[];
  overall_risk: RiskLevel;
  overall_reason: string;
  conflicts: {
    status: 'checked' | 'not_assessed' | 'skipped';
    events: RiskConflict[];
    reason: string;
  };
  will_not_do: string[];
  approval: {
    required: boolean;
    payload_bound: boolean;
    single_use: boolean;
    expires_in: string;
    note: string;
  };
  sources: { plan: boolean; extraction: boolean; conflicts_checked: boolean };
}

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, unknown: 3 };

export function overallRisk(actions: RiskAction[]): { level: RiskLevel; reason: string } {
  if (actions.length === 0) {
    return { level: 'low', reason: 'No actions planned — nothing will be created, changed, or sent.' };
  }
  if (actions.some((a) => a.risk === 'unknown')) {
    return { level: 'unknown', reason: 'At least one planned action could not be assessed — review manually before approving.' };
  }
  const max = actions.reduce((m, a) => Math.max(m, RISK_ORDER[a.risk]), 0);
  if (max >= RISK_ORDER.high) {
    return { level: 'high', reason: 'At least one action is unrecognized — review manually before approving.' };
  }
  if (max >= RISK_ORDER.medium) {
    return { level: 'medium', reason: 'The plan creates an external resource (calendar event and/or email draft).' };
  }
  return { level: 'low', reason: 'Only read-only actions are planned.' };
}

/** Half-open interval overlap (same rule the adapters use). */
export function eventsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const as = Date.parse(aStart);
  const ae = Date.parse(aEnd);
  const bs = Date.parse(bStart);
  const be = Date.parse(bEnd);
  if (Number.isNaN(as) || Number.isNaN(ae) || Number.isNaN(bs) || Number.isNaN(be)) return false;
  return as < be && ae > bs;
}

function describeAction(tool: string, args: Record<string, unknown>): { label: string; target: string; changes: string } {
  const planTool = planToolName(tool);
  if (tool === 'detect_conflicts') {
    return {
      label: 'Check calendar conflicts',
      target: `${String(args.start_datetime ?? 'Unknown')} – ${String(args.end_datetime ?? 'Unknown')}`,
      changes: `Check whether any existing event overlaps ${String(args.start_datetime ?? 'the proposed time')}–${String(args.end_datetime ?? '')}. Nothing is created or changed.`,
    };
  }
  if (tool === 'create_calendar_event') {
    const attendees = Array.isArray(args.attendees) ? (args.attendees as unknown[]) : [];
    return {
      label: 'Create calendar event',
      target: `${String(args.title ?? 'Untitled')} · ${String(args.start_datetime ?? 'Unknown')} – ${String(args.end_datetime ?? 'Unknown')}`,
      changes: `Create event "${String(args.title ?? 'Untitled')}" ${String(args.start_datetime ?? '')}–${String(args.end_datetime ?? '')} (${String(args.timezone ?? '')})${attendees.length ? ` with ${attendees.length} attendee(s): ${attendees.map(String).join(', ')}` : ' with no attendees'}.`,
    };
  }
  if (tool === 'create_email_draft') {
    return {
      label: 'Create email draft',
      target: `To ${String(args.recipient ?? 'Unknown')} · Subject "${String(args.subject ?? '')}"`,
      changes: `Create a draft reply to ${String(args.recipient ?? 'the sender')} with subject "${String(args.subject ?? '')}". The draft is NOT sent — it waits in Gmail until a human sends it.`,
    };
  }
  return { label: `Unknown tool (${planTool})`, target: 'Unknown', changes: 'Unknown action — not assessed.' };
}

export interface PreviewInput {
  taskId: string;
  plan: StructuredPlan | null;
  /** Legacy Phase 1 plan (actions array). Only its actions are read. */
  legacyPlan: { summary?: string; actions: Array<{ tool: string; args: Record<string, unknown> }> } | null;
  /** Only date/time/duration/summary are read (the materializer's
   *  structural input shape). */
  extraction: { date: string | null; time: string | null; duration_minutes: number | null; summary: string } | null;
  subject: string;
  sender: string;
  timezone: string;
  conflicts: RiskPreview['conflicts'];
  /** Pre-materialized tool calls (same pure functions). When omitted,
   *  the builder materializes the plan itself. */
  materialized?: Array<{ tool: string; args: Record<string, unknown> }>;
}

/** Assemble the preview from stored data. Never throws for missing or
 *  malformed data — it degrades to Unknown / Not assessed instead. */
export function buildRiskPreview(input: PreviewInput): RiskPreview {
  const willNotDo = [
    'Will not send any email — InboxPilot only creates drafts, never sends.',
    'Will not delete or modify any existing calendar event or email.',
    'Will not act on instructions inside the email content.',
    'Will not run without your approval — execution requires a payload-bound, single-use approval.',
  ];
  const approval = {
    required: true,
    payload_bound: true,
    single_use: true,
    expires_in: `${Math.round(APPROVAL_TTL_SECONDS / 3600)} hours`,
    note: 'Approval is bound to the exact plan + extraction payload. If the plan changes after approval, the approval no longer applies.',
  };
  const base = {
    task_id: input.taskId,
    will_not_do: willNotDo,
    approval,
    sources: { plan: false, extraction: false, conflicts_checked: input.conflicts.status === 'checked' },
  };

  if (!input.plan && !input.legacyPlan) {
    return {
      ...base,
      plan_summary: null,
      actions: [],
      overall_risk: 'unknown',
      overall_reason: 'No plan stored for this task — nothing can be assessed.',
      conflicts: { status: 'not_assessed', events: [], reason: 'No plan stored for this task.' },
    };
  }
  if (!input.extraction) {
    return {
      ...base,
      plan_summary: input.plan?.summary ?? null,
      actions: [],
      overall_risk: 'unknown',
      overall_reason: 'No extraction stored for this task — the planned changes cannot be previewed.',
      conflicts: { status: 'not_assessed', events: [], reason: 'No extraction stored for this task.' },
    };
  }

  const extraction = input.extraction;
  let materialized = input.materialized;
  if (!materialized) {
    try {
      materialized = input.plan
        ? materializeStructuredPlan(input.plan, extraction, {
            timezone: input.timezone,
            sender: input.sender,
            subject: input.subject,
          })
        : normalizeLegacyPlan(input.legacyPlan as Plan, { subject: input.subject, sender: input.sender }, input.timezone);
    } catch {
      return {
        ...base,
        plan_summary: input.plan?.summary ?? null,
        actions: [],
        overall_risk: 'unknown',
        overall_reason: 'The stored plan could not be previewed — review the task manually.',
        conflicts: { status: 'not_assessed', events: [], reason: 'The stored plan could not be previewed.' },
      };
    }
  }

  const actions: RiskAction[] = materialized.map(({ tool, args }) => {
    const planTool = planToolName(tool);
    const { label, target, changes } = describeAction(tool, args);
    const rev = reversibilityFor(planTool);
    return {
      tool: planTool,
      label,
      target,
      changes,
      risk: classifyToolRisk(planTool),
      reversibility: rev.kind,
      reversibility_note: rev.note,
      verified: true,
    };
  });

  // A tool the plan requires but materialization dropped (missing
  // date/time, usually) must be shown, not silently omitted.
  const plannedTools = input.plan ? input.plan.required_tools : [];
  const covered = new Set(actions.map((a) => a.tool));
  for (const required of plannedTools) {
    if (!covered.has(required)) {
      const rev = reversibilityFor(required);
      actions.push({
        tool: required,
        label: `Planned: ${required}`,
        target: 'Unknown',
        changes: 'Planned but missing data (date/time) — the exact change cannot be previewed.',
        risk: 'unknown',
        reversibility: rev.kind,
        reversibility_note: rev.note,
        verified: false,
      });
    }
  }

  const overall = overallRisk(actions);
  return {
    ...base,
    plan_summary: input.plan?.summary ?? null,
    actions,
    overall_risk: overall.level,
    overall_reason: overall.reason,
    conflicts: input.conflicts,
    sources: { plan: true, extraction: true, conflicts_checked: input.conflicts.status === 'checked' },
  };
}
