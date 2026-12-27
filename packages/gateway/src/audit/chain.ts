/**
 * The tamper-evident audit chain.
 *
 * Each record's hash covers its sequence number, the previous record's hash and the canonical
 * JSON of its payload (RFC 8785), so changing, inserting or deleting any record breaks every
 * hash after it. Rewriting the whole chain from some point on is caught by the daily anchors:
 * a head hash written to separate storage that the chain must still contain.
 *
 * Pure apart from SHA-256 through Web Crypto, which is deterministic and present both in
 * Workers and in Node, so the gateway and the command-line verifier run this same file.
 */
import canonicalize from "canonicalize";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditRecord {
  readonly seq: number;
  readonly prevHash: string;
  /** Canonical JSON (RFC 8785) of the event. */
  readonly payload: string;
  readonly hash: string;
}

export interface ChainHead {
  readonly seq: number;
  readonly hash: string;
}

/** A head hash recorded outside the chain's own storage. */
export interface Anchor {
  readonly date: string;
  readonly seq: number;
  readonly hash: string;
}

export type BreakReason =
  | "sequence" // a record is missing, repeated or out of order
  | "previous-hash" // a record does not point at the record before it
  | "hash" // a record's hash does not match its content
  | "not-canonical" // the payload is not in canonical form
  | "anchor-mismatch" // the record an anchor names has a different hash
  | "truncated"; // an anchor names a record the chain no longer has

export interface ChainBreak {
  readonly seq: number;
  readonly reason: BreakReason;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly records: number;
  readonly head: ChainHead | null;
  readonly firstBreak: ChainBreak | null;
  readonly anchorsChecked: number;
}

/** RFC 8785 canonical JSON. Throws on values JSON cannot represent. */
export function canonicalJson(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) {
    throw new TypeError("the value has no JSON representation");
  }
  return text;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hashInput(seq: number, prevHash: string, payload: string): string {
  return `${String(seq)}\n${prevHash}\n${payload}`;
}

/** The record that follows `head` (or starts the chain) for this event. */
export async function link(head: ChainHead | null, event: unknown): Promise<AuditRecord> {
  const seq = head === null ? 1 : head.seq + 1;
  const prevHash = head === null ? GENESIS_HASH : head.hash;
  const payload = canonicalJson(event);
  return { seq, prevHash, payload, hash: await sha256Hex(hashInput(seq, prevHash, payload)) };
}

export interface VerifyOptions {
  /** Verify a window: the record just before the first one given. Defaults to the genesis. */
  readonly start?: ChainHead;
  /** Anchors to check. Anchors outside the verified window are ignored. */
  readonly anchors?: readonly Anchor[];
}

/** Walk the records in order and report the first break, if any. */
export async function verifyChain(
  records: Iterable<AuditRecord> | AsyncIterable<AuditRecord>,
  options: VerifyOptions = {},
): Promise<VerifyReport> {
  const start = options.start ?? { seq: 0, hash: GENESIS_HASH };
  const anchors = new Map<number, Anchor>();
  for (const anchor of options.anchors ?? []) {
    if (anchor.seq > start.seq) {
      anchors.set(anchor.seq, anchor);
    }
  }

  let previous: ChainHead = start;
  let count = 0;
  let anchorsChecked = 0;
  const report = (firstBreak: ChainBreak | null): VerifyReport => ({
    ok: firstBreak === null,
    records: count,
    head: count === 0 ? null : previous,
    firstBreak,
    anchorsChecked,
  });

  for await (const record of records) {
    if (record.seq !== previous.seq + 1) {
      return report({ seq: record.seq, reason: "sequence" });
    }
    if (record.prevHash !== previous.hash) {
      return report({ seq: record.seq, reason: "previous-hash" });
    }
    let canonical: string;
    try {
      canonical = canonicalJson(JSON.parse(record.payload));
    } catch {
      return report({ seq: record.seq, reason: "not-canonical" });
    }
    if (canonical !== record.payload) {
      return report({ seq: record.seq, reason: "not-canonical" });
    }
    if ((await sha256Hex(hashInput(record.seq, record.prevHash, record.payload))) !== record.hash) {
      return report({ seq: record.seq, reason: "hash" });
    }
    const anchor = anchors.get(record.seq);
    if (anchor !== undefined) {
      if (anchor.hash !== record.hash) {
        return report({ seq: record.seq, reason: "anchor-mismatch" });
      }
      anchorsChecked += 1;
      anchors.delete(record.seq);
    }
    previous = { seq: record.seq, hash: record.hash };
    count += 1;
  }

  const beyond = [...anchors.keys()].filter((seq) => seq > previous.seq);
  if (beyond.length > 0) {
    return report({ seq: Math.min(...beyond), reason: "truncated" });
  }
  return report(null);
}
