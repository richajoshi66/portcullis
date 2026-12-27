import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  GENESIS_HASH,
  canonicalJson,
  link,
  sha256Hex,
  verifyChain,
  type AuditRecord,
} from "../../src/audit/chain.ts";

async function chainOf(events: readonly unknown[]): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  for (const event of events) {
    const previous = records.at(-1);
    records.push(
      await link(previous === undefined ? null : { seq: previous.seq, hash: previous.hash }, event),
    );
  }
  return records;
}

const events = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `e${String(i)}`, tool: "notes.search", n: i }));

describe("the audit chain", () => {
  it("starts at sequence 1 from the genesis hash and links each record to the one before", async () => {
    const [first, second] = await chainOf(events(2));
    expect(first).toMatchObject({ seq: 1, prevHash: GENESIS_HASH });
    expect(second?.prevHash).toBe(first?.hash);
    expect(first?.hash).toBe(await sha256Hex(`1\n${GENESIS_HASH}\n${first?.payload ?? ""}`));
  });

  it("stores payloads in RFC 8785 canonical form, whatever the key order", async () => {
    const [record] = await chainOf([{ b: 1, a: [true, null, "x"] }]);
    expect(record?.payload).toBe('{"a":[true,null,"x"],"b":1}');
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
  });

  it("verifies an intact chain and reports its head", async () => {
    const records = await chainOf(events(5));
    const report = await verifyChain(records);
    expect(report).toEqual({
      ok: true,
      records: 5,
      head: { seq: 5, hash: records[4]?.hash },
      firstBreak: null,
      anchorsChecked: 0,
    });
    expect(await verifyChain([])).toMatchObject({ ok: true, records: 0, head: null });
  });

  it("detects any single change to any field of any record", async () => {
    const records = await chainOf(events(6));
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.constantFrom("seq", "prevHash", "payload", "hash"),
        fc.integer({ min: 1, max: 1000 }),
        async (index, field, salt) => {
          const tampered = records.map((record) => ({ ...record }));
          const target = tampered[index];
          if (target === undefined) {
            return;
          }
          if (field === "seq") {
            tampered[index] = { ...target, seq: target.seq + salt };
          } else if (field === "payload") {
            tampered[index] = {
              ...target,
              payload: canonicalJson({ ...JSON.parse(target.payload), n: -salt }),
            };
          } else {
            // A repeated hex digit, never the original value: record 1's prevHash is the
            // genesis hash, 64 zeros, which salt % 16 === 0 would reproduce unchanged.
            const digit = salt % 16;
            const replace = (d: number) => d.toString(16).repeat(64);
            const value =
              replace(digit) === target[field] ? replace((digit + 1) % 16) : replace(digit);
            tampered[index] = { ...target, [field]: value };
          }
          expect(tampered[index]).not.toEqual(target);
          const report = await verifyChain(tampered);
          expect(report.ok).toBe(false);
          expect(report.firstBreak?.seq).toBeLessThanOrEqual(
            Math.max(target.seq, tampered[index].seq),
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("names the reason for each kind of break", async () => {
    const records = await chainOf(events(3));
    const [a, b, c] = records as [AuditRecord, AuditRecord, AuditRecord];
    expect((await verifyChain([a, c])).firstBreak).toEqual({ seq: 3, reason: "sequence" });
    expect((await verifyChain([a, { ...b, prevHash: GENESIS_HASH }])).firstBreak).toEqual({
      seq: 2,
      reason: "previous-hash",
    });
    expect((await verifyChain([a, { ...b, hash: GENESIS_HASH }])).firstBreak).toEqual({
      seq: 2,
      reason: "hash",
    });
    expect((await verifyChain([{ ...a, payload: '{ "id": "e0" }' }])).firstBreak).toEqual({
      seq: 1,
      reason: "not-canonical",
    });
    expect((await verifyChain([{ ...a, payload: "not json" }])).firstBreak).toEqual({
      seq: 1,
      reason: "not-canonical",
    });
  });

  it("catches a chain rewritten after an anchor, and one truncated below an anchor", async () => {
    const records = await chainOf(events(4));
    const anchor = { date: "2027-01-04", seq: 3, hash: records[2]?.hash ?? "" };
    expect(await verifyChain(records, { anchors: [anchor] })).toMatchObject({
      ok: true,
      anchorsChecked: 1,
    });

    // A rewrite from record 2 onwards is internally consistent, but the anchor no longer matches.
    const rewritten = [records[0] as AuditRecord, ...(await chainOf(events(4))).slice(1)];
    const head = records[0] as AuditRecord;
    let previous = { seq: head.seq, hash: head.hash };
    const forged: AuditRecord[] = [head];
    for (const record of rewritten.slice(1)) {
      const next = await link(previous, { forged: record.seq });
      forged.push(next);
      previous = { seq: next.seq, hash: next.hash };
    }
    expect((await verifyChain(forged, { anchors: [anchor] })).firstBreak).toEqual({
      seq: 3,
      reason: "anchor-mismatch",
    });
    expect((await verifyChain(records.slice(0, 2), { anchors: [anchor] })).firstBreak).toEqual({
      seq: 3,
      reason: "truncated",
    });
  });

  it("verifies a window from a known start and ignores anchors before it", async () => {
    const records = await chainOf(events(4));
    const start = { seq: 2, hash: records[1]?.hash ?? "" };
    const early = { date: "2027-01-01", seq: 1, hash: "f".repeat(64) };
    expect(await verifyChain(records.slice(2), { start, anchors: [early] })).toMatchObject({
      ok: true,
      records: 2,
      anchorsChecked: 0,
    });
  });
});
