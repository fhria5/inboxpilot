// State machine: RECEIVED -> CLASSIFYING -> EXTRACTING -> PLANNING -> READY,
// plus NEEDS_CLARIFICATION and FAILED. Illegal transitions are rejected.
// Legacy Phase 1 lowercase statuses are normalized to RECEIVED on first run.
//
// Phase 5.1 audit — persisted task status semantics (tasks.status, lowercase).
// The agent state (uppercase, task_transitions) and the persisted status are
// two views of the same task and MUST agree; the Phase 5.1 bug was that
// agent-run saved 'received' for a NEEDS_CLARIFICATION outcome (and left
// the status stale on agent failure), so the dashboard showed "received"
// while the pipeline showed completed stages.
//
// Persisted status meanings:
//   received            - ingested, agent has not finished a run yet.
//   extracted           - classic flow: extraction stored, no plan yet.
//   planned             - a plan exists. If the plan has write tools and no
//                         valid approval, the task NEEDS APPROVAL (derived,
//                         see effectiveStatusOf) — 'planned' itself does not
//                         say whether approval exists.
//   awaiting_approval   - MISLEADING NAME, kept for compatibility: this is
//                         set by the approve endpoint AFTER approval, so it
//                         means "approved, waiting for execution". Execute
//                         requires exactly this status.
//   needs_clarification - agent finished but needs human input (vague email
//                         or security quarantine). Not the same as approval.
//   policy_denied       - execution was refused by the policy engine
//                         (kill switch active at execution time). Not the
//                         same as human approval, and not a generic failure.
//   executed            - executed but NOT yet verified (partial / dry-run /
//                         unverified). Never reported as completed.
//   verified            - every side effect independently read back VERIFIED.
//   blocked             - paused by kill-switch activation (prior status is
//                         saved in a recovery record and restored on
//                         deactivation).
//   failed              - agent run or execution failed.
//
// Agent state -> persisted status mapping (agent-run save path):
//   READY               -> 'planned'
//   NEEDS_CLARIFICATION -> 'needs_clarification'
//   FAILED              -> 'failed'
import type { Phase2State } from './schemas.ts';

const TRANSITIONS: Record<Phase2State, Phase2State[]> = {
  RECEIVED: ['CLASSIFYING', 'FAILED'],
  CLASSIFYING: ['EXTRACTING', 'FAILED'],
  EXTRACTING: ['PLANNING', 'FAILED'],
  PLANNING: ['READY', 'NEEDS_CLARIFICATION', 'FAILED'],
  READY: [],
  NEEDS_CLARIFICATION: [],
  FAILED: [],
};

export function canTransition(from: Phase2State, to: Phase2State): boolean {
  return (TRANSITIONS[from] ?? []).includes(to);
}

const LEGACY_MAP: Record<string, Phase2State> = {
  received: 'RECEIVED',
  extracted: 'RECEIVED',
  planned: 'RECEIVED',
  awaiting_approval: 'RECEIVED',
  executed: 'RECEIVED',
  verified: 'RECEIVED',
  blocked: 'FAILED',
  failed: 'FAILED',
  needs_clarification: 'NEEDS_CLARIFICATION',
  policy_denied: 'FAILED',
};

export function normalizeState(raw: string): Phase2State {
  if ((Object.keys(TRANSITIONS) as string[]).includes(raw)) return raw as Phase2State;
  return LEGACY_MAP[raw] ?? 'RECEIVED';
}

export function isTerminal(state: Phase2State): boolean {
  return state === 'READY' || state === 'NEEDS_CLARIFICATION' || state === 'FAILED';
}

/** Legal persisted-status transitions (tasks.status). A transition not in
 *  this table is a bug, not a state the UI should ever display. Reruns are
 *  allowed from terminal states back into the pipeline ('planned' /
 *  'needs_clarification'), and 'verified'/'executed' tasks may be re-run
 *  by the agent (legacy reset, recorded in the audit log). Self-transitions
 *  (re-extract, re-plan) are always allowed. */
export const TASK_STATUS_TRANSITIONS: Record<string, string[]> = {
  received: ['extracted', 'planned', 'needs_clarification', 'failed', 'blocked'],
  extracted: ['planned', 'needs_clarification', 'failed', 'blocked'],
  planned: ['extracted', 'awaiting_approval', 'needs_clarification', 'failed', 'blocked'],
  awaiting_approval: ['executed', 'verified', 'failed', 'policy_denied', 'blocked'],
  executed: ['verified', 'failed', 'blocked', 'planned', 'needs_clarification'],
  verified: ['planned', 'needs_clarification', 'failed'],
  blocked: ['planned', 'awaiting_approval', 'failed'],
  failed: ['planned', 'needs_clarification'],
  needs_clarification: ['planned', 'failed', 'blocked'],
  policy_denied: ['planned', 'failed', 'blocked'],
};

export function canSetTaskStatus(from: string, to: string): boolean {
  if (from === to) return true;
  return (TASK_STATUS_TRANSITIONS[from] ?? []).includes(to);
}

/** Display (derived) status for a task row. The persisted status stays the
 *  source of truth; this only makes implicit states explicit for humans:
 *  - a 'planned' task whose plan has write tools and no valid approval
 *    NEEDS APPROVAL (clarification is not approval, and a read-only plan
 *    genuinely needs none);
 *  - 'awaiting_approval' is shown by its meaning, "approved", because the
 *    stored name reads backwards (approval already happened).
 *  Read-only plans never imply approval is unnecessary "for another
 *  reason": if policy requires review (e.g. kill switch), the task is
 *  'policy_denied' / 'blocked', not silently approved. */
export function effectiveStatusOf(task: {
  status: string;
  plan_json?: string | null;
  plan?: { required_tools?: unknown } | null;
}): string {
  const status = String(task.status || '');
  if (status !== 'planned') {
    if (status === 'awaiting_approval') return 'approved';
    return status;
  }
  let tools: unknown[] = [];
  if (task.plan && Array.isArray(task.plan.required_tools)) {
    tools = task.plan.required_tools;
  } else if (task.plan_json) {
    try {
      const p = JSON.parse(task.plan_json) as { required_tools?: unknown; actions?: Array<{ tool?: unknown }> };
      if (Array.isArray(p?.required_tools)) tools = p.required_tools;
      else if (Array.isArray(p?.actions)) tools = p.actions.map((a) => a.tool);
    } catch {
      tools = [];
    }
  }
  const writeTools = tools.filter((t) => /create|send|delete|update/i.test(String(t)));
  return writeTools.length > 0 ? 'needs_approval' : 'planned';
}

/** Human-readable label for a persisted or effective status. */
export const TASK_STATUS_LABELS: Record<string, string> = {
  received: 'Diterima',
  extracted: 'Diekstrak',
  planned: 'Direncanakan',
  needs_approval: 'Butuh approval',
  approved: 'Disetujui — siap eksekusi',
  awaiting_approval: 'Disetujui — siap eksekusi',
  needs_clarification: 'Butuh klarifikasi',
  policy_denied: 'Ditolak policy',
  executed: 'Dieksekusi — belum terverifikasi',
  verified: 'Terverifikasi',
  blocked: 'Diblokir kill switch',
  failed: 'Gagal',
};
