import type { Anchor, AuditRecord, ChainHead } from "../../src/audit/chain.ts";
import { takeToken, type Bucket } from "../../src/policy/bucket.ts";
import type { Limit } from "../../src/policy/document.ts";
import type { Appended, AnchorStore, AuditStore } from "../../src/ports/audit.ts";
import type { CallLog, CallQuery, CallRow } from "../../src/ports/calls.ts";
import type {
  ObservedTool,
  ToolCatalog,
  ToolEntry,
  ToolStatus,
  ToolVersion,
} from "../../src/ports/catalog.ts";
import type { PolicyStore, StoredPolicy } from "../../src/ports/policies.ts";
import type { RateLimiter } from "../../src/ports/rate-limit.ts";
import type { Sessions } from "../../src/ports/sessions.ts";
import type {
  ApprovalRecord,
  ApprovalStatus,
  Approvals,
  Decided,
  NewApproval,
} from "../../src/ports/approvals.ts";
import { taint, use, type SessionState, type Step } from "../../src/policy/session.ts";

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
/** The tool catalog contract in memory: pin on first sight, quarantine on change. */
export class MemoryToolCatalog implements ToolCatalog {
  readonly tools = new Map<string, Omit<ToolEntry, "definition">>();
  readonly versionsByTool = new Map<string, ToolVersion[]>();
  lookups = 0;

  private entry(key: string): ToolEntry | null {
    const tool = this.tools.get(key);
    const pinned = this.versionsByTool.get(key)?.find((version) => version.hash === tool?.hash);
    return tool === undefined || pinned === undefined
      ? null
      : { ...tool, definition: pinned.definition };
  }

  find(upstream: string, name: string): Promise<ToolEntry | null> {
    this.lookups += 1;
    return Promise.resolve(this.entry(`${upstream}\n${name}`));
  }

  record(
    upstream: string,
    tools: readonly ObservedTool[],
    at: string,
  ): Promise<readonly ToolEntry[]> {
    for (const tool of tools) {
      const key = `${upstream}\n${tool.name}`;
      const versions = this.versionsByTool.get(key) ?? [];
      if (!versions.some((version) => version.hash === tool.hash)) {
        versions.push({ hash: tool.hash, definition: tool.definition, firstSeen: at });
      }
      this.versionsByTool.set(key, versions);
      const known = this.tools.get(key);
      if (known === undefined) {
        this.tools.set(key, {
          upstream,
          name: tool.name,
          status: "active",
          hash: tool.hash,
          firstSeen: at,
          lastSeen: at,
          changedAt: null,
        });
      } else if (known.hash !== tool.hash) {
        this.tools.set(key, {
          ...known,
          status: "quarantined",
          lastSeen: at,
          changedAt: known.status === "active" ? at : known.changedAt,
        });
      } else {
        this.tools.set(key, { ...known, lastSeen: at });
      }
    }
    const names = new Set(tools.map((tool) => tool.name));
    return Promise.resolve(
      [...names]
        .map((name) => this.entry(`${upstream}\n${name}`))
        .filter((entry): entry is ToolEntry => entry !== null),
    );
  }

  list(upstream: string | null, status: ToolStatus | null): Promise<readonly ToolEntry[]> {
    return Promise.resolve(
      [...this.tools.keys()]
        .map((key) => this.entry(key))
        .filter((entry): entry is ToolEntry => entry !== null)
        .filter(
          (entry) =>
            (upstream === null || entry.upstream === upstream) &&
            (status === null || entry.status === status),
        ),
    );
  }

  versions(upstream: string, name: string): Promise<readonly ToolVersion[]> {
    return Promise.resolve(this.versionsByTool.get(`${upstream}\n${name}`) ?? []);
  }

  approve(upstream: string, name: string, hash: string): Promise<ToolEntry | null> {
    const key = `${upstream}\n${name}`;
    const known = this.tools.get(key);
    if (known === undefined || !this.versionsByTool.get(key)?.some((v) => v.hash === hash)) {
      return Promise.resolve(null);
    }
    this.tools.set(key, { ...known, hash, status: "active", changedAt: null });
    return Promise.resolve(this.entry(key));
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

/** Sessions in memory, on the same arithmetic as the Durable Object. */
export class MemorySessions implements Sessions {
  readonly states = new Map<string, SessionState>();
  /** Set to make every call fail, as an unreachable store would. */
  failing: "labels" | "taint" | null = null;

  constructor(private readonly clock: () => number) {}

  private apply(key: string, step: (previous: SessionState | null) => Step): readonly string[] {
    const next = step(this.states.get(key) ?? null);
    if (next.store !== null) {
      this.states.set(key, next.store);
    }
    return next.labels;
  }

  labels(key: string, idleMs: number): Promise<readonly string[]> {
    if (this.failing === "labels") {
      return Promise.reject(new Error("session store unreachable"));
    }
    return Promise.resolve(this.apply(key, (previous) => use(previous, this.clock(), idleMs)));
  }

  taint(key: string, taints: readonly string[], idleMs: number): Promise<void> {
    if (this.failing === "taint") {
      return Promise.reject(new Error("session store unreachable"));
    }
    this.apply(key, (previous) => taint(previous, taints, this.clock(), idleMs));
    return Promise.resolve();
  }
}

/** Approval requests in memory, with the D1 store's rules (one pending per call, one use per grant). */
export class MemoryApprovals implements Approvals {
  readonly records = new Map<string, ApprovalRecord>();

  private update(id: string, change: Partial<ApprovalRecord>): ApprovalRecord {
    const next = { ...(this.records.get(id) as ApprovalRecord), ...change };
    this.records.set(id, next);
    return next;
  }

  private lapse(at: string, fingerprint: string | null): void {
    for (const record of this.records.values()) {
      if (
        record.status === "pending" &&
        record.expiresAt <= at &&
        (fingerprint === null || record.fingerprint === fingerprint)
      ) {
        this.update(record.id, { status: "expired", arguments: null });
      }
    }
  }

  consume(fingerprint: string, at: string): Promise<string | null> {
    const grant = [...this.records.values()].find(
      (record) =>
        record.fingerprint === fingerprint && record.status === "approved" && record.expiresAt > at,
    );
    if (grant === undefined) {
      return Promise.resolve(null);
    }
    this.update(grant.id, { status: "used", usedAt: at });
    return Promise.resolve(grant.id);
  }

  denied(fingerprint: string, at: string): Promise<ApprovalRecord | null> {
    return Promise.resolve(
      [...this.records.values()].find(
        (record) =>
          record.fingerprint === fingerprint && record.status === "denied" && record.expiresAt > at,
      ) ?? null,
    );
  }

  hold(request: NewApproval): Promise<ApprovalRecord> {
    this.lapse(request.createdAt, request.fingerprint);
    const pending = [...this.records.values()].find(
      (record) => record.fingerprint === request.fingerprint && record.status === "pending",
    );
    if (pending !== undefined) {
      return Promise.resolve(pending);
    }
    const record: ApprovalRecord = {
      ...request,
      status: "pending",
      expiresAt: new Date(Date.parse(request.createdAt) + request.timeoutMs).toISOString(),
      decidedBy: null,
      decidedAt: null,
      note: null,
      usedAt: null,
    };
    this.records.set(record.id, record);
    return Promise.resolve(record);
  }

  get(id: string): Promise<ApprovalRecord | null> {
    return Promise.resolve(this.records.get(id) ?? null);
  }

  list(
    status: ApprovalStatus | null,
    at: string,
    limit: number,
  ): Promise<readonly ApprovalRecord[]> {
    this.lapse(at, null);
    return Promise.resolve(
      [...this.records.values()]
        .filter((record) => status === null || record.status === status)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit),
    );
  }

  decide(
    id: string,
    decision: "approved" | "denied",
    by: string,
    note: string | null,
    at: string,
  ): Promise<Decided> {
    const record = this.records.get(id);
    if (record === undefined) {
      return Promise.resolve({ ok: false, why: "not-found" });
    }
    if (record.status !== "pending" || record.expiresAt <= at) {
      return Promise.resolve({ ok: false, why: "not-pending" });
    }
    return Promise.resolve({
      ok: true,
      record: this.update(id, {
        status: decision,
        decidedBy: by,
        decidedAt: at,
        note,
        arguments: null,
        expiresAt: new Date(Date.parse(at) + record.timeoutMs).toISOString(),
      }),
    });
  }
}
