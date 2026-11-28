// Deterministic planner (Phase 1): turns an extraction into a plan.
// It only PRODUCES plans from the allowlist. It never executes anything.
import type { Extraction, Plan } from '../types';

export function buildPlan(extraction: Extraction): Plan {
  const actions: Plan['actions'] = [];
  const tools = new Set<string>();
  if (extraction.intent === 'meeting' && extraction.date && extraction.time) {
    actions.push({
      tool: 'calendar.check_conflict',
      args: {
        date: extraction.date,
        time: extraction.time,
        duration_minutes: extraction.duration_minutes ?? 60,
      },
    });
    actions.push({
      tool: 'calendar.create_event',
      args: {
        date: extraction.date,
        time: extraction.time,
        duration_minutes: extraction.duration_minutes ?? 60,
        summary: extraction.summary,
      },
    });
    tools.add('calendar.check_conflict');
    tools.add('calendar.create_event');
  }
  if (
    extraction.intent === 'meeting' ||
    extraction.intent === 'deadline' ||
    extraction.intent === 'follow_up' ||
    extraction.intent === 'action'
  ) {
    actions.push({
      tool: 'gmail.create_draft',
      args: { summary: extraction.summary, intent: extraction.intent },
    });
    tools.add('gmail.create_draft');
  }
  const required = [...tools];
  return {
    summary:
      actions.length > 0
        ? `Plan: ${actions.map((a) => a.tool).join(', ')}`
        : 'No action needed — informational email.',
    actions,
    required_tools: required,
  };
}
