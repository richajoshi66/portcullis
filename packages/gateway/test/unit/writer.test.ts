import { describe, expect, it } from "vitest";

import { verifyChain } from "../../src/audit/chain.ts";
import type { CallEvent } from "../../src/audit/event.ts";
import { appendEvents, verifyWindow, writeAnchor } from "../../src/audit/writer.ts";
import { MemoryAnchorStore, MemoryAuditStore } from "../support/memory-stores.ts";

function event(id: string): CallEvent {
  return {
    v: 1,
    type: "call",
    id,
    at: "2027-01-04T09:00:00.000Z",
    requestId: `req-${id}`,
    principal: "agent-1",
    upstream: "notes",
    era: "modern",
    revision: "2026-07-28",
    rpc: { kind: "request", method: "tools/call", id: "1" },
    tool: "notes.search",
    argKeys: ["query"],
    argsDigest: "a".repeat(64),
    decision: "allow",
    reason: null,
    policyVersion: null,
    rule: null,
    session: null,
    labels: [],
    sessionLabels: [],
    taints: [],
    approval: null,
    status: 200,
    latencyMs: 3,
  };
}

const ids = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => event(`e${String(from + i).padStart(4, "0")}`));

describe("appendEvents", () => {
  it("appends a batch as one verifiable chain", async () => {
    const store = new MemoryAuditStore();
    expect(await appendEvents(store, ids(3))).toBe(3);
    expect(await appendEvents(store, ids(2, 3))).toBe(2);
    const report = await verifyChain(await store.page(0, 100));
    expect(report).toMatchObject({ ok: true, records: 5 });
  });

  it("skips events the queue delivers again, and duplicates within one batch", async () => {
    const store = new MemoryAuditStore();
    await appendEvents(store, ids(2));
    const [first] = ids(1);
    expect(await appendEvents(store, [...ids(2), ...(first === undefined ? [] : [first])])).toBe(0);
    expect(await appendEvents(store, [])).toBe(0);
    expect(store.rows).toHaveLength(2);
  });

  it("fails instead of forking when another writer took the next sequence number", async () => {
    const store = new MemoryAuditStore();
    await appendEvents(store, ids(1));
    const racing = new MemoryAuditStore();
    await appendEvents(racing, ids(1, 50));
    const [stolen] = racing.rows;
    if (stolen !== undefined) {
      // A second writer read the same head and appended first.
      const original = store.head.bind(store);
      store.head = async () => {
        const head = await original();
        store.rows.push({
          record: { ...stolen.record, seq: (head?.seq ?? 0) + 1 },
          eventId: "other",
          call: null,
        });
        return head;
      };
    }
    await expect(appendEvents(store, ids(1, 9))).rejects.toThrow("UNIQUE");
  });
});

describe("writeAnchor and verifyWindow", () => {
  it("anchors the current head, and writes nothing for an empty chain", async () => {
    const store = new MemoryAuditStore();
    const anchors = new MemoryAnchorStore();
    expect(await writeAnchor(store, anchors, new Date("2027-01-04T00:05:00Z"))).toBeNull();
    await appendEvents(store, ids(3));
    const anchor = await writeAnchor(store, anchors, new Date("2027-01-04T00:05:00Z"));
    expect(anchor).toMatchObject({ date: "2027-01-04", seq: 3 });
    expect(await anchors.list()).toEqual([anchor]);
  });

  it("verifies the chain in windows that hand over to each other", async () => {
    const store = new MemoryAuditStore();
    const anchors = new MemoryAnchorStore();
    await appendEvents(store, ids(7));
    await writeAnchor(store, anchors, new Date("2027-01-04T00:05:00Z"));

    const first = await verifyWindow(store, anchors, 0, 3);
    expect(first).toMatchObject({ ok: true, records: 3, next: 3, anchorsChecked: 0 });
    const second = await verifyWindow(store, anchors, 3, 3);
    expect(second).toMatchObject({ ok: true, records: 3, next: 6 });
    const last = await verifyWindow(store, anchors, 6, 3);
    expect(last).toMatchObject({ ok: true, records: 1, next: null, anchorsChecked: 1 });
  });

  it("reports deleted records: a window start that is gone, and an anchor past the head", async () => {
    const store = new MemoryAuditStore();
    const anchors = new MemoryAnchorStore();
    await appendEvents(store, ids(4));
    await writeAnchor(store, anchors, new Date("2027-01-04T00:05:00Z"));
    expect(await verifyWindow(store, anchors, 9, 3)).toMatchObject({
      ok: false,
      firstBreak: { seq: 9, reason: "sequence" },
    });
    store.rows.splice(2);
    expect(await verifyWindow(store, anchors, 0, 10)).toMatchObject({
      ok: false,
      firstBreak: { seq: 4, reason: "truncated" },
    });
  });
});

describe("the calls projection", () => {
  it("writes a call row with each call record, and none for a policy change", async () => {
    const store = new MemoryAuditStore();
    const policy = {
      v: 1 as const,
      type: "policy" as const,
      id: "p1",
      at: "2027-01-04T09:00:00.000Z",
      requestId: "req-p1",
      principal: "admin-1",
      version: 2,
      digest: "c".repeat(64),
    };
    await appendEvents(store, [
      { ...event("a"), decision: "deny", reason: "rule", rule: "no-deleting", policyVersion: 2 },
      policy,
    ]);
    expect(store.rows.map((row) => row.call)).toEqual([
      {
        seq: 1,
        id: "a",
        at: "2027-01-04T09:00:00.000Z",
        principal: "agent-1",
        upstream: "notes",
        method: "tools/call",
        tool: "notes.search",
        decision: "deny",
        reason: "rule",
        rule: "no-deleting",
        policyVersion: 2,
        status: 200,
        latencyMs: 3,
      },
      null,
    ]);
    expect(await store.call("a")).toMatchObject({ seq: 1 });
    expect(await store.call("p1")).toBeNull();
  });
});
