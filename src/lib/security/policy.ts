// Deterministic policy engine (Phase 4). Every side effect passes through
// evaluatePolicy immediately before execution, inside the Phase 3 manager.
// Default deny: an unknown action is always DENIED. Read tools are ALLOWED;
// writes need a valid, unexpired, one-time approval. A live kill switch
// denies every write. Policy decisions never come from email content.
import type { PermissionLevel } from '../exec/registry.ts';
import type { ExecutionMode } from '../exec/adapters.ts';
import { getToolDefinition } from '../exec/registry.ts';

export type PolicyResult = 'ALLOWED' | 'DENIED' | 'NEEDS_APPROVAL';

export interface PolicyDecision {
  result: PolicyResult;
  reason: string;
  action: string;
  resource: string;
  permission_level: PermissionLevel | 'unknown';
  execution_mode: ExecutionMode;
  approval_required: boolean;
}

export interface PolicyInput {
  tool: string;
  mode: ExecutionMode;
  approvalValid: boolean;
  killSwitchActive: boolean;
}

export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const def = getToolDefinition(input.tool);
  if (!def) {
    return {
      result: 'DENIED',
      reason: `unknown tool: ${input.tool}`,
      action: input.tool,
      resource: input.tool,
      permission_level: 'unknown',
      execution_mode: input.mode,
      approval_required: true,
    };
  }
  const base = {
    action: def.tool_name,
    resource: def.tool_name,
    permission_level: def.permission_level,
    execution_mode: input.mode,
    approval_required: def.permission_level !== 'read',
  };
  if (input.killSwitchActive && def.permission_level !== 'read') {
    return { ...base, result: 'DENIED', reason: 'kill switch active' };
  }
  if (def.permission_level === 'read') {
    return { ...base, result: 'ALLOWED', reason: 'read tool' };
  }
  // write / external_write: approval is the gate. Sandbox and live are
  // treated identically — the mode does not relax the requirement.
  if (input.approvalValid) {
    return { ...base, result: 'ALLOWED', reason: 'valid approval' };
  }
  return { ...base, result: 'NEEDS_APPROVAL', reason: 'write tool requires approval' };
}
