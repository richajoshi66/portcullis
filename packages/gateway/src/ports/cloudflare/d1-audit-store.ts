/** The audit chain in D1 (SQLite). */
import type { AuditRecord, ChainHead } from "../../audit/chain.ts";
import type { AuditStore } from "../audit.ts";

/** D1 allows 100 bound parameters per statement. */
const ID_CHUNK = 90;

interface RecordRow {
  seq: number;
  prev_hash: string;
  payload: string;
  hash: string;
}

export class D1AuditStore implements AuditStore {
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

  async append(
    records: readonly { readonly record: AuditRecord; readonly eventId: string }[],
  ): Promise<void> {
    const recordedAt = this.now().toISOString();
    const insert = this.db.prepare(
      "INSERT INTO audit_chain (seq, event_id, prev_hash, hash, payload, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    // A D1 batch runs in one transaction: every record lands or none does.
    await this.db.batch(
      records.map(({ record, eventId }) =>
        insert.bind(record.seq, eventId, record.prevHash, record.hash, record.payload, recordedAt),
      ),
    );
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
