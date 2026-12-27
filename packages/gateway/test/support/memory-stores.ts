import type { Anchor, AuditRecord, ChainHead } from "../../src/audit/chain.ts";
import type { AnchorStore, AuditStore } from "../../src/ports/audit.ts";

/** The audit store contract in memory, including the unique sequence and event id. */
export class MemoryAuditStore implements AuditStore {
  readonly rows: { record: AuditRecord; eventId: string }[] = [];

  head(): Promise<ChainHead | null> {
    const last = this.rows.at(-1);
    return Promise.resolve(
      last === undefined ? null : { seq: last.record.seq, hash: last.record.hash },
    );
  }

  existing(eventIds: readonly string[]): Promise<ReadonlySet<string>> {
    const ids = new Set(this.rows.map((row) => row.eventId));
    return Promise.resolve(new Set(eventIds.filter((id) => ids.has(id))));
  }

  append(
    records: readonly { readonly record: AuditRecord; readonly eventId: string }[],
  ): Promise<void> {
    const seqs = new Set(this.rows.map((row) => row.record.seq));
    const ids = new Set(this.rows.map((row) => row.eventId));
    for (const { record, eventId } of records) {
      if (seqs.has(record.seq) || ids.has(eventId)) {
        return Promise.reject(new Error("UNIQUE constraint failed"));
      }
    }
    this.rows.push(...records.map((row) => ({ ...row })));
    return Promise.resolve();
  }

  page(afterSeq: number, limit: number): Promise<readonly AuditRecord[]> {
    return Promise.resolve(
      this.rows
        .map((row) => row.record)
        .filter((record) => record.seq > afterSeq)
        .slice(0, limit),
    );
  }
}

export class MemoryAnchorStore implements AnchorStore {
  readonly anchors: Anchor[] = [];

  put(anchor: Anchor): Promise<void> {
    const index = this.anchors.findIndex((existing) => existing.date === anchor.date);
    if (index >= 0) {
      this.anchors[index] = anchor;
    } else {
      this.anchors.push(anchor);
    }
    return Promise.resolve();
  }

  list(): Promise<readonly Anchor[]> {
    return Promise.resolve([...this.anchors].sort((a, b) => a.seq - b.seq));
  }
}
