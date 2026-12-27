/**
 * Appends a batch of events to the chain. The queue delivers at least once and may deliver a
 * batch again, so events already in the chain are skipped. One consumer runs at a time (the
 * queue's max_concurrency is 1); the unique sequence number makes a second writer fail loudly
 * instead of forking the chain.
 */
import type { Appended, AnchorStore, AuditStore } from "../ports/audit.ts";
import type { CallRow } from "../ports/calls.ts";
import { link, verifyChain, type Anchor, type AuditRecord, type VerifyReport } from "./chain.ts";
import type { AuditEvent, CallEvent } from "./event.ts";

function callRow(seq: number, event: CallEvent): CallRow {
  return {
    seq,
    id: event.id,
    at: event.at,
    principal: event.principal,
    upstream: event.upstream,
    method: event.rpc.method,
    tool: event.tool,
    decision: event.decision,
    reason: event.reason,
    rule: event.rule,
    policyVersion: event.policyVersion,
    status: event.status,
    latencyMs: event.latencyMs,
  };
}

export async function appendEvents(
  store: AuditStore,
  events: readonly AuditEvent[],
): Promise<number> {
  const unique = [...new Map(events.map((event) => [event.id, event])).values()];
  if (unique.length === 0) {
    return 0;
  }
  const seen = await store.existing(unique.map((event) => event.id));
  const fresh = unique.filter((event) => !seen.has(event.id));
  let head = await store.head();
  const records: Appended[] = [];
  for (const event of fresh) {
    const record = await link(head, event);
    records.push({
      record,
      eventId: event.id,
      call: event.type === "call" ? callRow(record.seq, event) : null,
    });
    head = { seq: record.seq, hash: record.hash };
  }
  if (records.length > 0) {
    await store.append(records);
  }
  return records.length;
}

/** Record today's head outside the chain. Returns the anchor, or null for an empty chain. */
export async function writeAnchor(
  store: AuditStore,
  anchors: AnchorStore,
  at: Date,
): Promise<Anchor | null> {
  const head = await store.head();
  if (head === null) {
    return null;
  }
  const anchor: Anchor = { date: at.toISOString().slice(0, 10), seq: head.seq, hash: head.hash };
  await anchors.put(anchor);
  return anchor;
}

async function* pages(
  store: AuditStore,
  afterSeq: number,
  limit: number,
): AsyncGenerator<AuditRecord> {
  let after = afterSeq;
  let remaining = limit;
  while (remaining > 0) {
    const page = await store.page(after, Math.min(remaining, 500));
    if (page.length === 0) {
      return;
    }
    yield* page;
    after = page.at(-1)?.seq ?? after;
    remaining -= page.length;
  }
}

/**
 * Verify up to `limit` records after `afterSeq`, with the anchors inside that window. A window
 * that does not start at the genesis starts from the stored hash of the record before it.
 */
export async function verifyWindow(
  store: AuditStore,
  anchors: AnchorStore,
  afterSeq: number,
  limit: number,
): Promise<VerifyReport & { readonly next: number | null }> {
  let start: { seq: number; hash: string } | undefined;
  if (afterSeq > 0) {
    const [before] = await store.page(afterSeq - 1, 1);
    if (before?.seq !== afterSeq) {
      return {
        ok: false,
        records: 0,
        head: null,
        firstBreak: { seq: afterSeq, reason: "sequence" },
        anchorsChecked: 0,
        next: null,
      };
    }
    start = { seq: before.seq, hash: before.hash };
  }
  const all = await anchors.list();
  const headSeq = (await store.head())?.seq ?? 0;
  const windowEnd = Math.min(afterSeq + limit, headSeq);
  // Anchors inside the window are checked here. Anchors past the head are checked only by the
  // window that reaches the head, where they prove records were deleted.
  const reachesHead = windowEnd === headSeq;
  const inWindow = all.filter((anchor) => anchor.seq <= windowEnd || reachesHead);
  const report = await verifyChain(
    pages(store, afterSeq, limit),
    start === undefined ? { anchors: inWindow } : { start, anchors: inWindow },
  );
  const last = report.head?.seq ?? afterSeq;
  return { ...report, next: report.ok && last < headSeq ? last : null };
}
