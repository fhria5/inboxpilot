// Tamper-evident audit chain (Phase 4). Each audit row carries a sequence
// number and a SHA-256 hash over a canonical JSON serialization of the
// event plus the previous row's hash, so any modified, deleted or reordered
// record is detectable. The chain is application-level tamper evidence:
// it proves the records the worker wrote were not silently altered, but it
// does NOT claim absolute immutability — that would require an independent
// external anchor, which this system does not have.
// Rows written before the Phase 4 migration have NULL seq/event_hash and
// are reported as a legacy prefix (counted, never verified as chained).
export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ChainableAuditEvent {
  seq: number;
  timestamp: string;
  actor: string;
  task_id: string | null;
  event_type: string;
  action: string;
  decision: string;
  result: string;
  detail: string;
  previous_hash: string;
}

export function canonicalAuditEvent(e: ChainableAuditEvent): string {
  // Fixed key order: JSON.stringify preserves insertion order for string
  // keys, so this is the canonical serialization.
  return JSON.stringify({
    seq: e.seq,
    timestamp: e.timestamp,
    actor: e.actor,
    task_id: e.task_id,
    event_type: e.event_type,
    action: e.action,
    decision: e.decision,
    result: e.result,
    detail: e.detail,
    previous_hash: e.previous_hash,
  });
}

export async function computeEventHash(e: ChainableAuditEvent): Promise<string> {
  return sha256Hex(canonicalAuditEvent(e));
}

export interface AuditChainRow {
  id: number;
  seq: number | null;
  created_at: string;
  actor: string | null;
  task_id: string | null;
  event_type: string | null;
  action: string;
  decision: string | null;
  result: string | null;
  detail: string;
  previous_hash: string | null;
  event_hash: string | null;
}

export interface AuditVerification {
  /** Chain integrity over the chained scope only (legacy rows excluded). */
  verified: boolean;
  /** 'verified' — no issues and no legacy rows.
   *  'verified_with_legacy' — chain intact, but legacy rows exist: they
   *  are counted, NEVER verified. A legacy row must never make the UI
   *  green without the legacy caveat.
   *  'integrity_failure' — a hash mismatch, broken link, or missing
   *  sequence was found in the chained scope. */
  status: 'verified' | 'verified_with_legacy' | 'integrity_failure';
  checked: number;
  legacy_count: number;
  issues: string[];
}

export async function verifyAuditChain(db: D1Database): Promise<AuditVerification> {
  const rows = (
    await db
      .prepare(
        'SELECT id, seq, created_at, actor, task_id, event_type, action, decision, result, detail, previous_hash, event_hash FROM audit_log ORDER BY id ASC',
      )
      .bind()
      .all<AuditChainRow>()
  ).results;
  const issues: string[] = [];
  const legacy = rows.filter((r) => r.seq === null || r.seq === undefined);
  const chained = rows
    .filter((r) => r.seq !== null && r.seq !== undefined)
    .sort((a, b) => (a.seq as number) - (b.seq as number));
  // Sequences must be contiguous starting at 1. A gap means a missing record.
  for (let i = 0; i < chained.length; i++) {
    if (chained[i].seq !== i + 1) {
      issues.push(`missing_sequence: expected seq ${i + 1}, found ${chained[i].seq} at audit id ${chained[i].id}`);
      break;
    }
  }
  for (let i = 0; i < chained.length; i++) {
    const row = chained[i];
    const expectedPrev = i === 0 ? 'GENESIS' : chained[i - 1].event_hash;
    if (row.previous_hash !== expectedPrev) {
      issues.push(`broken_link: seq ${row.seq} previous_hash does not match previous event_hash`);
    }
    const expectedHash = await computeEventHash({
      seq: row.seq as number,
      timestamp: row.created_at,
      actor: row.actor ?? 'system',
      task_id: row.task_id,
      event_type: row.event_type ?? 'task',
      action: row.action,
      decision: row.decision ?? '',
      result: row.result ?? '',
      detail: row.detail ?? '',
      previous_hash: row.previous_hash ?? 'GENESIS',
    });
    if (row.event_hash !== expectedHash) {
      issues.push(`hash_mismatch: seq ${row.seq} event_hash does not match recomputed hash`);
    }
  }
  return {
    verified: issues.length === 0,
    status: issues.length > 0 ? 'integrity_failure' : legacy.length > 0 ? 'verified_with_legacy' : 'verified',
    checked: chained.length,
    legacy_count: legacy.length,
    issues,
  };
}
