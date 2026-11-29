// Shared types for the InboxPilot worker (fresh implementation).
export type TaskStatus =
  | 'received'
  | 'extracted'
  | 'planned'
  | 'awaiting_approval'
  | 'executed'
  | 'verified'
  | 'blocked'
  | 'failed'
  | 'needs_clarification'
  | 'policy_denied';

export interface TaskRow {
  id: string;
  idempotency_key: string;
  subject: string;
  sender: string;
  body: string;
  status: TaskStatus;
  extraction_json: string | null;
  plan_json: string | null;
  classification_json: string | null;
  context_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  TIMEZONE?: string;
  EXECUTION_MODE?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Admin token for all sensitive endpoints (Phase 5.2, fail closed).
   *  REQUIRED: when unset, every admin/operator endpoint refuses with
   *  401 — in every execution mode. Set it as a Worker secret
   *  (`wrangler secret put ADMIN_TOKEN`); never commit it, never log it. */
  ADMIN_TOKEN?: string;
  /** Optional extra allowed OAuth redirect origins (Phase 6.0).
   *  Comma-separated exact origins, e.g. a preview deployment URL.
   *  The production origin and http://localhost are always allowed;
   *  anything else is rejected. Never set this to a wildcard. */
  OAUTH_ALLOWED_ORIGINS?: string;
}

export interface Extraction {
  intent: 'meeting' | 'deadline' | 'follow_up' | 'action' | 'info' | 'other';
  date: string | null;
  time: string | null;
  duration_minutes: number | null;
  summary: string;
}

export interface PlanAction {
  tool: string;
  args: Record<string, unknown>;
}

export interface Plan {
  summary: string;
  actions: PlanAction[];
  required_tools: string[];
}

export type ToolName = 'calendar.check_conflict' | 'calendar.create_event' | 'gmail.create_draft';

export interface ToolResult {
  tool: string;
  status: 'dry_run' | 'ok' | 'blocked' | 'error';
  detail: string;
  verified: boolean;
}
