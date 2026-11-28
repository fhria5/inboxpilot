// State machine: RECEIVED -> CLASSIFYING -> EXTRACTING -> PLANNING -> READY,
// plus NEEDS_CLARIFICATION and FAILED. Illegal transitions are rejected.
// Legacy Phase 1 lowercase statuses are normalized to RECEIVED on first run.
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
};

export function normalizeState(raw: string): Phase2State {
  if ((Object.keys(TRANSITIONS) as string[]).includes(raw)) return raw as Phase2State;
  return LEGACY_MAP[raw] ?? 'RECEIVED';
}

export function isTerminal(state: Phase2State): boolean {
  return state === 'READY' || state === 'NEEDS_CLARIFICATION' || state === 'FAILED';
}
