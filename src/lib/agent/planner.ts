// Structured deterministic planner: produces plans only, never executes tools.
// Ambiguous / unknown / spam inputs get clarification plans instead.
import { StructuredPlanSchema, type Classification, type Extraction, type StructuredPlan } from './schemas.ts';

export function buildStructuredPlan(
  classification: Classification,
  extraction: Extraction,
): StructuredPlan {
  if (classification.category === 'spam' && !extraction.clarification_flags.includes('security_quarantine')) {
    const plan = {
      summary: 'Spam — no action, quarantined.',
      required_tools: [],
      clarification_needed: false,
      clarification_questions: [],
    };
    return StructuredPlanSchema.parse(plan);
  }
  if (classification.category === 'unknown' || extraction.needs_clarification) {
    const questions: string[] = [];
    if (extraction.clarification_flags.includes('empty_email')) {
      questions.push('Email is empty — what is it about?');
    }
    if (extraction.clarification_flags.includes('missing_date') || extraction.clarification_flags.some((f) => f.startsWith('vague_'))) {
      questions.push('Which date does this refer to?');
    }
    if (extraction.clarification_flags.includes('missing_time')) {
      questions.push('At what time?');
    }
    if (extraction.clarification_flags.includes('security_quarantine')) {
      questions.push(
        'This email contains content that looks like an instruction injection. No automated action will be taken — please review it manually.',
      );
    }
    if (questions.length === 0) questions.push('Could you clarify the request?');
    const plan = {
      summary: 'Needs clarification before any action.',
      required_tools: [],
      clarification_needed: true,
      clarification_questions: questions,
    };
    return StructuredPlanSchema.parse(plan);
  }
  const tools: StructuredPlan['required_tools'] = [];
  if (classification.category === 'meeting_request' && extraction.date && extraction.time) {
    tools.push('calendar.check_conflict', 'calendar.create_event');
  }
  if (classification.category !== 'informational') {
    tools.push('gmail.create_draft');
  }
  const plan = {
    summary:
      tools.length > 0
        ? `Ready: ${tools.join(', ')}`
        : 'Informational — no action needed.',
    required_tools: tools,
    clarification_needed: false,
    clarification_questions: [],
  };
  return StructuredPlanSchema.parse(plan);
}
