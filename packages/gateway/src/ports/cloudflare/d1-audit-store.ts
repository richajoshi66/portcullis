/** The audit chain in D1 (SQLite), and the calls table written alongside it. */
import type { AuditRecord, ChainHead } from "../../audit/chain.ts";
import type { Decision } from "../../audit/event.ts";
import type { Appended, AuditStore } from "../audit.ts";
import type { CallLog, CallQuery, CallRow } from "../calls.ts";

/** D1 allows 100 bound parameters per statement. */
const ID_CHUNK = 90;

interface RecordRow {
  seq: number;
  prev_hash: string;
  payload: string;
  hash: string;
}

interface CallTableRow {
  seq: number;
  event_id: string;
  at: string;
  principal: string;
  upstream: string;
  method: string | null;
  tool: string | null;
  decision: Decision;
  reason: string | null;
  rule: string | null;
  policy_version: number | null;
  status: number;
  latency_ms: number;
}

const CALL_COLUMNS =
  "seq, event_id, at, principal, upstream, method, tool, decision, reason, rule, policy_version, status, latency_ms";

function fromCallRow(row: CallTableRow): CallRow {
  return {
    seq: row.seq,
    id: row.event_id,
    at: row.at,
    principal: row.principal,
    upstream: row.upstream,
    method: row.method,
    tool: row.tool,
    decision: row.decision,
    reason: row.reason,
    rule: row.rule,
    policyVersion: row.policy_version,
    status: row.status,
    latencyMs: row.latency_ms,
  };
}

export class D1AuditStore implements AuditStore, CallLog {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async head(): Promise<ChainHead | null> {
    const row = await this.db
      .prepare("SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1")
      .first<{ seq: number; hash: string }>();
    return row === null ? null : { seq: row.seq, hash: row.hash };
  }

  async existing(eventIds: readonly string[]): Promise<ReadonlySet<string>> {
    const found = new Set<string>();
    for (let i = 0; i < eventIds.length; i += ID_CHUNK) {
      const chunk = eventIds.slice(i, i + ID_CHUNK);
      const marks = chunk.map(() => "?").join(", ");
      const { results } = await this.db
        .prepare(`SELECT event_id FROM audit_chain WHERE event_id IN (${marks})`)
        .bind(...chunk)
        .all<{ event_id: string }>();
      for (const row of results) {
        found.add(row.event_id);
      }
    }
    return found;
  }

  async append(records: readonly Appended[]): Promise<void> {
    const recordedAt = this.now().toISOString();
    const insert = this.db.prepare(
      "INSERT INTO audit_chain (seq, event_id, prev_hash, hash, payload, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertCall = this.db.prepare(
      `INSERT INTO calls (${CALL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const statements: D1PreparedStatement[] = [];
    for (const { record, eventId, call } of records) {
      statements.push(
        insert.bind(record.seq, eventId, record.prevHash, record.hash, record.payload, recordedAt),
      );
      if (call !== null) {
        statements.push(
          insertCall.bind(
            call.seq,
            call.id,
            call.at,
            call.principal,
            call.upstream,
            call.method,
            call.tool,
            call.decision,
            call.reason,
            call.rule,
            call.policyVersion,
            call.status,
            call.latencyMs,
          ),
        );
      }
    }
    // A D1 batch runs in one transaction: every record and its call row land, or none do.
    await this.db.batch(statements);
  }

  async calls(query: CallQuery): Promise<readonly CallRow[]> {
    const where: string[] = [];
    const values: (string | number)[] = [];
    const filters: [string, string | null][] = [
      ["decision", query.decision],
      ["tool", query.tool],
      ["principal", query.principal],
      ["upstream", query.upstream],
    ];
    for (const [column, value] of filters) {
      if (value !== null) {
        where.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (query.after !== null) {
      where.push("seq > ?");
      values.push(query.after);
    }
    const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
    const order = query.after === null ? "DESC" : "ASC";
    const { results } = await this.db
      .prepare(`SELECT ${CALL_COLUMNS} FROM calls ${clause} ORDER BY seq ${order} LIMIT ?`)
      .bind(...values, query.limit)
      .all<CallTableRow>();
    return results.map(fromCallRow);
  }

  async call(id: string): Promise<CallRow | null> {
    const row = await this.db
      .prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE event_id = ?`)
      .bind(id)
      .first<CallTableRow>();
    return row === null ? null : fromCallRow(row);
  }

  async page(afterSeq: number, limit: number): Promise<readonly AuditRecord[]> {
    const { results } = await this.db
      .prepare(
        "SELECT seq, prev_hash, payload, hash FROM audit_chain WHERE seq > ? ORDER BY seq LIMIT ?",
      )
      .bind(afterSeq, limit)
      .all<RecordRow>();
    return results.map((row) => ({
      seq: row.seq,
      prevHash: row.prev_hash,
      payload: row.payload,
      hash: row.hash,
    }));
  }
}
