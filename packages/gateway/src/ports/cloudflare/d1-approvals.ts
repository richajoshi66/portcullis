/**
 * Approval requests in D1. Every change of state is one conditional statement, so concurrent
 * decisions, holds and uses of one request cannot interleave: exactly one decision wins, at
 * most one request per call is pending, and a grant is used once.
 */
import type {
  ApprovalRecord,
  ApprovalStatus,
  Approvals,
  Decided,
  NewApproval,
} from "../approvals.ts";

interface ApprovalRow {
  id: string;
  fingerprint: string;
  status: ApprovalStatus;
  principal: string;
  session: string | null;
  upstream: string;
  method: string;
  target: string;
  arg_keys: string;
  arguments: string | null;
  rule: string;
  reason: string | null;
  policy_version: number;
  labels: string;
  session_labels: string;
  timeout_ms: number;
  created_ms: number;
  expires_ms: number;
  decided_by: string | null;
  decided_ms: number | null;
  note: string | null;
  used_ms: number | null;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function fromRow(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    status: row.status,
    principal: row.principal,
    session: row.session,
    upstream: row.upstream,
    method: row.method,
    target: row.target,
    argKeys: JSON.parse(row.arg_keys) as string[],
    arguments:
      row.arguments === null ? null : (JSON.parse(row.arguments) as Record<string, unknown>),
    rule: row.rule,
    reason: row.reason,
    policyVersion: row.policy_version,
    labels: JSON.parse(row.labels) as string[],
    sessionLabels: JSON.parse(row.session_labels) as string[],
    timeoutMs: row.timeout_ms,
    createdAt: new Date(row.created_ms).toISOString(),
    expiresAt: new Date(row.expires_ms).toISOString(),
    decidedBy: row.decided_by,
    decidedAt: iso(row.decided_ms),
    note: row.note,
    usedAt: iso(row.used_ms),
  };
}

/** Arguments larger than this are not kept for review: the request shows only their names. */
const MAX_STORED_ARGUMENTS = 64 * 1024;

export class D1Approvals implements Approvals {
  constructor(private readonly db: D1Database) {}

  async consume(fingerprint: string, at: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        `UPDATE approvals SET status = 'used', used_ms = ?2
         WHERE id = (SELECT id FROM approvals
                     WHERE fingerprint = ?1 AND status = 'approved' AND expires_ms > ?2
                     ORDER BY decided_ms LIMIT 1)
           AND status = 'approved'
         RETURNING id`,
      )
      .bind(fingerprint, Date.parse(at))
      .first<{ id: string }>();
    return row?.id ?? null;
  }

  async denied(fingerprint: string, at: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE fingerprint = ? AND status = 'denied' AND expires_ms > ?
         ORDER BY decided_ms DESC LIMIT 1`,
      )
      .bind(fingerprint, Date.parse(at))
      .first<ApprovalRow>();
    return row === null ? null : fromRow(row);
  }

  async hold(request: NewApproval): Promise<ApprovalRecord> {
    const created = Date.parse(request.createdAt);
    const args = request.arguments === null ? null : JSON.stringify(request.arguments);
    const kept = args !== null && args.length <= MAX_STORED_ARGUMENTS ? args : null;
    const [, , selected] = await this.db.batch<ApprovalRow>([
      this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', arguments = NULL
           WHERE fingerprint = ?1 AND status = 'pending' AND expires_ms <= ?2`,
        )
        .bind(request.fingerprint, created),
      this.db
        .prepare(
          `INSERT INTO approvals (id, fingerprint, status, principal, session, upstream, method,
             target, arg_keys, arguments, rule, reason, policy_version, labels, session_labels,
             timeout_ms, created_ms, expires_ms)
           VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
             ?16, ?16 + ?15)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          request.id,
          request.fingerprint,
          request.principal,
          request.session,
          request.upstream,
          request.method,
          request.target,
          JSON.stringify(request.argKeys),
          kept,
          request.rule,
          request.reason,
          request.policyVersion,
          JSON.stringify(request.labels),
          JSON.stringify(request.sessionLabels),
          request.timeoutMs,
          created,
        ),
      this.db
        .prepare(`SELECT * FROM approvals WHERE fingerprint = ? AND status = 'pending'`)
        .bind(request.fingerprint),
    ]);
    const row = selected?.results[0];
    if (row === undefined) {
      throw new Error("approval request not stored");
    }
    return fromRow(row);
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .prepare(`SELECT * FROM approvals WHERE id = ?`)
      .bind(id)
      .first<ApprovalRow>();
    return row === null ? null : fromRow(row);
  }

  async list(
    status: ApprovalStatus | null,
    at: string,
    limit: number,
  ): Promise<readonly ApprovalRecord[]> {
    const [, selected] = await this.db.batch<ApprovalRow>([
      this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', arguments = NULL
           WHERE status = 'pending' AND expires_ms <= ?`,
        )
        .bind(Date.parse(at)),
      this.db
        .prepare(
          `SELECT * FROM approvals WHERE (?1 IS NULL OR status = ?1)
           ORDER BY created_ms DESC, id LIMIT ?2`,
        )
        .bind(status, limit),
    ]);
    return (selected?.results ?? []).map(fromRow);
  }

  async decide(
    id: string,
    decision: "approved" | "denied",
    by: string,
    note: string | null,
    at: string,
  ): Promise<Decided> {
    const row = await this.db
      .prepare(
        `UPDATE approvals SET status = ?2, decided_by = ?3, note = ?4, decided_ms = ?5,
           expires_ms = ?5 + timeout_ms, arguments = NULL
         WHERE id = ?1 AND status = 'pending' AND expires_ms > ?5
         RETURNING *`,
      )
      .bind(id, decision, by, note, Date.parse(at))
      .first<ApprovalRow>();
    if (row !== null) {
      return { ok: true, record: fromRow(row) };
    }
    return { ok: false, why: (await this.get(id)) === null ? "not-found" : "not-pending" };
  }
}
