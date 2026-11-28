// Zod schemas for the Agent Core. Every Gemini output is validated against
// these before it is trusted; a failed validation means fallback, never a guess.
import { z } from 'zod';

export const CATEGORIES = [
  'meeting_request',
  'deadline',
  'follow_up',
  'action_required',
  'informational',
  'spam',
  'unknown',
] as const;

export type Category = (typeof CATEGORIES)[number];

export const ClassificationSchema = z.object({
  category: z.enum(CATEGORIES),
  confidence: z.number().min(0).max(1),
  reason: z.string().max(500),
});
export type Classification = z.infer<typeof ClassificationSchema>;

function realDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const ExtractionSchema = z.object({
  date: z
    .string()
    .nullable()
    .refine((v) => v === null || realDate(v), { message: 'not a real calendar date' }),
  time: z
    .string()
    .nullable()
    .refine((v) => v === null || /^([01]\d|2[0-3]):[0-5]\d$/.test(v), { message: 'bad time' }),
  duration_minutes: z.number().int().positive().max(1440).nullable(),
  summary: z.string().max(500),
  needs_clarification: z.boolean(),
  clarification_flags: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export const StructuredPlanSchema = z.object({
  summary: z.string().max(500),
  required_tools: z
    .array(
      z.enum(['calendar.check_conflict', 'calendar.create_event', 'gmail.create_draft']),
    )
    .default([]),
  clarification_needed: z.boolean(),
  clarification_questions: z.array(z.string()).default([]),
});
export type StructuredPlan = z.infer<typeof StructuredPlanSchema>;

export const PHASE2_STATES = [
  'RECEIVED',
  'CLASSIFYING',
  'EXTRACTING',
  'PLANNING',
  'READY',
  'NEEDS_CLARIFICATION',
  'FAILED',
] as const;

export type Phase2State = (typeof PHASE2_STATES)[number];

export const Phase2StateSchema = z.enum(PHASE2_STATES);
