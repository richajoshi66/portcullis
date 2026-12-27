import type { Anchor, AuditRecord, ChainHead } from "../../src/audit/chain.ts";
import { takeToken, type Bucket } from "../../src/policy/bucket.ts";
import type { Limit } from "../../src/policy/document.ts";
import type { Appended, AnchorStore, AuditStore } from "../../src/ports/audit.ts";
import type { CallLog, CallQuery, CallRow } from "../../src/ports/calls.ts";
import type { ObservedTool, ToolCatalog, ToolEntry } from "../../src/ports/catalog.ts";
import type { PolicyStore, StoredPolicy } from "../../src/ports/policies.ts";
import type { RateLimiter } from "../../src/ports/rate-limit.ts";

/** The audit store contract in memory, including the unique sequence and event id. */
export class MemoryAuditStore implements AuditStore, CallLog {
  readonly rows: Appended[] = [];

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

  append(records: readonly Appended[]): Promise<void> {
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

  calls(query: CallQuery): Promise<readonly CallRow[]> {
    const rows = this.rows
      .map((row) => row.call)
      .filter((call): call is CallRow => call !== null)
      .filter(
        (call) =>
          (query.decision === null || call.decision === query.decision) &&
          (query.tool === null || call.tool === query.tool) &&
          (query.principal === null || call.principal === query.principal) &&
          (query.upstream === null || call.upstream === query.upstream) &&
          (query.after === null || call.seq > query.after),
      );
    const ordered = query.after === null ? rows.reverse() : rows;
    return Promise.resolve(ordered.slice(0, query.limit));
  }

  call(id: string): Promise<CallRow | null> {
    return Promise.resolve(this.rows.find((row) => row.call?.id === id)?.call ?? null);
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

/** Policy versions in memory, numbered from 1 like the D1 table. */
export class MemoryPolicyStore implements PolicyStore {
  readonly versions: StoredPolicy[] = [];

  latest(): Promise<StoredPolicy | null> {
    return Promise.resolve(this.versions.at(-1) ?? null);
  }

  save(policy: Omit<StoredPolicy, "version">): Promise<StoredPolicy> {
    const stored = { ...policy, version: this.versions.length + 1 };
    this.versions.push(stored);
    return Promise.resolve(stored);
  }
}

/** The tool catalog in memory, keeping each tool's first-seen time as the D1 upsert does. */
export class MemoryToolCatalog implements ToolCatalog {
  readonly tools = new Map<string, ToolEntry>();
  lookups = 0;

  find(upstream: string, name: string): Promise<ToolEntry | null> {
    this.lookups += 1;
    return Promise.resolve(this.tools.get(`${upstream}\n${name}`) ?? null);
  }

  record(tools: readonly ObservedTool[], at: string): Promise<void> {
    for (const tool of tools) {
      const key = `${tool.upstream}\n${tool.name}`;
      const firstSeen = this.tools.get(key)?.firstSeen ?? at;
      this.tools.set(key, { ...tool, firstSeen, lastSeen: at });
    }
    return Promise.resolve();
  }

  list(upstream: string | null): Promise<readonly ToolEntry[]> {
    return Promise.resolve(
      [...this.tools.values()].filter((tool) => upstream === null || tool.upstream === upstream),
    );
  }
}

/** Token buckets in memory, on the given clock. */
export function memoryRateLimiter(clock: () => number): RateLimiter & {
  readonly buckets: Map<string, Bucket>;
} {
  const buckets = new Map<string, Bucket>();
  const limiter = (bucket: string, limit: Limit) => {
    const taken = takeToken(buckets.get(bucket) ?? null, limit, clock());
    buckets.set(bucket, taken.bucket);
    return Promise.resolve({ allowed: taken.allowed, retryAfterMs: taken.retryAfterMs });
  };
  return Object.assign(limiter, { buckets });
}
