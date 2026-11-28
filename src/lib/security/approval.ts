// Human approval (Phase 4): payload-bound, expiring, one-time approvals.
// An approval request binds a specific task + action + payload hash
// (SHA-256 of the stored plan_json + '|' + extraction_json). If the plan or
// extraction changes after approval, the hash no longer matches and a new
// approval is required. Approvals expire (24 h default) and are consumed
// on first use. Email content can never approve its own requested actions:
// approval endpoints are separate, human-facing HTTP calls.
import { sha256Hex } from './audit-chain.ts';
import { nowIso } from '../db.ts';

export const APPROVAL_TTL_SECONDS = 86_400; // 24 hours

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'used' | 'superseded';

export interface ApprovalRequest {
  id: string;
  task_id: string;
  action: string;
  tool_names_json: string | null;
  payload_hash: string;
  status: ApprovalStatus;
  requested_by: string | null;
  approved_by: string | null;
  expires_at: string;
  used_at: string | null;
  created_at: string;
  updated_at: string;
}

export function newApprovalId(): string {
  return `apr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function approvalExpiryIso(createdAt: string, ttlSeconds = APPROVAL_TTL_SECONDS): string {
  return new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString();
}

export async function computePayloadHash(planJson: string | null, extractionJson: string | null): Promise<string> {
  return sha256Hex(`${planJson ?? ''}|${extractionJson ?? ''}`);
}

export async function createApprovalRequest(
  db: D1Database,
  input: {
    taskId: string;
    action: string;
    toolNames: string[];
    payloadHash: string;
    requestedBy?: string;
    expiresInSeconds?: number;
  },
): Promise<ApprovalRequest> {
  const now = nowIso();
  const ttl = input.expiresInSeconds ?? APPROVAL_TTL_SECONDS;
  const req: ApprovalRequest = {
    id: newApprovalId(),
    task_id: input.taskId,
    action: input.action,
    tool_names_json: JSON.stringify(input.toolNames),
    payload_hash: input.payloadHash,
    status: 'pending',
    requested_by: input.requestedBy ?? 'user',
    approved_by: null,
    expires_at: approvalExpiryIso(now, ttl),
    used_at: null,
    created_at: now,
    updated_at: now,
  };
  await db
    .prepare(
      'INSERT INTO approval_requests (id, task_id, action, tool_names_json, payload_hash, status, requested_by, approved_by, expires_at, used_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      req.id, req.task_id, req.action, req.tool_names_json, req.payload_hash, req.status,
      req.requested_by, req.approved_by, req.expires_at, req.used_at, req.created_at, req.updated_at,
    )
    .run();
  return req;
}

export async function getApprovalRequest(db: D1Database, id: string): Promise<ApprovalRequest | null> {
  return db.prepare('SELECT * FROM approval_requests WHERE id = ?').bind(id).first<ApprovalRequest>();
}

export async function getLatestApprovalRequest(db: D1Database, taskId: string): Promise<ApprovalRequest | null> {
  // Latest by created_at, later row wins on a tie (same-millisecond
  // creation). Done in JS so the result does not depend on the DB's
  // ordering of equal timestamps.
  const rows = await listApprovalRequests(db, taskId);
  return rows.length > 0 ? rows[0] : null;
}

export async function listApprovalRequests(db: D1Database, taskId: string): Promise<ApprovalRequest[]> {
  const rows = (
    await db.prepare('SELECT * FROM approval_requests WHERE task_id = ?').bind(taskId).all<ApprovalRequest>()
  ).results;
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function approveApprovalRequest(
  db: D1Database,
  id: string,
  by: string,
): Promise<{ ok: boolean; reason?: string; request: ApprovalRequest | null }> {
  const req = await getApprovalRequest(db, id);
  if (!req) return { ok: false, reason: 'approval request not found', request: null };
  if (req.status !== 'pending') return { ok: false, reason: `approval request is ${req.status}`, request: req };
  if (Date.now() > Date.parse(req.expires_at)) {
    await db.prepare("UPDATE approval_requests SET status = ?, updated_at = ? WHERE id = ?").bind('expired', nowIso(), id).run();
    return { ok: false, reason: 'approval request expired', request: { ...req, status: 'expired' } };
  }
  const now = nowIso();
  await db
    .prepare('UPDATE approval_requests SET status = ?, approved_by = ?, updated_at = ? WHERE id = ?')
    .bind('approved', by, now, id)
    .run();
  return { ok: true, request: { ...req, status: 'approved', approved_by: by, updated_at: now } };
}

export async function rejectApprovalRequest(
  db: D1Database,
  id: string,
  by: string,
): Promise<{ ok: boolean; reason?: string; request: ApprovalRequest | null }> {
  const req = await getApprovalRequest(db, id);
  if (!req) return { ok: false, reason: 'approval request not found', request: null };
  if (req.status !== 'pending') return { ok: false, reason: `approval request is ${req.status}`, request: req };
  const now = nowIso();
  await db
    .prepare('UPDATE approval_requests SET status = ?, approved_by = ?, updated_at = ? WHERE id = ?')
    .bind('rejected', by, now, id)
    .run();
  return { ok: true, request: { ...req, status: 'rejected', approved_by: by, updated_at: now } };
}

export async function markApprovalUsed(db: D1Database, id: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare('UPDATE approval_requests SET status = ?, used_at = ?, updated_at = ? WHERE id = ?')
    .bind('used', now, now, id)
    .run();
}

/** Supersede any open (pending/approved) requests for a task — used when a
 *  fresh approval cycle starts, so at most one request can be live. */
export async function supersedeTaskApprovals(db: D1Database, taskId: string): Promise<void> {
  const rows = await listApprovalRequests(db, taskId);
  for (const row of rows) {
    if (row.status === 'pending' || row.status === 'approved') {
      await db
        .prepare('UPDATE approval_requests SET status = ?, updated_at = ? WHERE id = ?')
        .bind('superseded', nowIso(), row.id)
        .run();
    }
  }
}

export interface TaskApprovalCheck {
  valid: boolean;
  reason: string;
  request: ApprovalRequest | null;
}

/** Verify the latest approval request for a task: it must exist, be in the
 *  approved state, be unexpired, and still match the task's current payload
 *  hash. Anything else is rejected and the caller must not execute. */
export async function verifyTaskApproval(
  db: D1Database,
  task: { id: string; plan_json: string | null; extraction_json: string | null },
): Promise<TaskApprovalCheck> {
  const req = await getLatestApprovalRequest(db, task.id);
  if (!req) return { valid: false, reason: 'no approval request for this task', request: null };
  if (req.status !== 'approved') return { valid: false, reason: `approval request is ${req.status}`, request: req };
  if (Date.now() > Date.parse(req.expires_at)) {
    return { valid: false, reason: 'approval expired', request: req };
  }
  const hash = await computePayloadHash(task.plan_json, task.extraction_json);
  if (hash !== req.payload_hash) {
    return { valid: false, reason: 'payload changed after approval', request: req };
  }
  return { valid: true, reason: 'approved', request: req };
}
