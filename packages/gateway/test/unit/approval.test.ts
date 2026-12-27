/** The wait loop's rare turns, against a scripted store: a request that vanishes, lapses, or whose grant another call used first. */
import { describe, expect, it } from "vitest";

import { seekApproval, type ApprovalGate, type Held } from "../../src/gate/approval.ts";
import type { ApprovalRecord, Approvals } from "../../src/ports/approvals.ts";

const RECORD: ApprovalRecord = {
  id: "ap_1",
  fingerprint: "f".repeat(64),
  status: "pending",
  principal: "agent-1",
  session: null,
  upstream: "lab",
  method: "tools/call",
  target: "mail.send",
  argKeys: [],
  arguments: {},
  rule: "ask",
  reason: null,
  policyVersion: 1,
  labels: [],
  sessionLabels: [],
  timeoutMs: 600_000,
  createdAt: "2027-01-04T09:00:00.000Z",
  expiresAt: "2027-01-04T09:10:00.000Z",
  decidedBy: null,
  decidedAt: null,
  note: null,
  usedAt: null,
};

const HELD: Held = {
  rule: "ask",
  timeoutMs: 600_000,
  message: null,
  policyVersion: 1,
  principal: "agent-1",
  session: null,
  sessionKey: "agent-1\n",
  upstream: "lab",
  call: { method: "tools/call", target: "mail.send", arguments: {} },
  labels: [],
  sessionLabels: [],
};

function gateWith(latest: ApprovalRecord | null): ApprovalGate & { sleeps: number } {
  let now = Date.parse(RECORD.createdAt);
  const approvals: Approvals = {
    consume: () => Promise.resolve(null),
    denied: () => Promise.resolve(null),
    hold: () => Promise.resolve(RECORD),
    get: () => Promise.resolve(latest),
    list: () => Promise.resolve([]),
    decide: () => Promise.resolve({ ok: false, why: "not-found" }),
  };
  const gate = {
    approvals,
    approvalWaitMs: 10_000,
    approvalPollMs: 1000,
    sleeps: 0,
    sleep: (ms: number) => {
      now += ms;
      gate.sleeps += 1;
      return Promise.resolve();
    },
    clock: () => now,
    newId: () => "1",
  };
  return gate;
}

describe("waiting for a decision", () => {
  it("stops waiting when the request has vanished", async () => {
    const gate = gateWith(null);
    expect(await seekApproval(gate, HELD)).toEqual({ kind: "held", record: RECORD });
    expect(gate.sleeps).toBe(1);
  });

  it("stops waiting when the request lapsed or was used", async () => {
    const lapsed = { ...RECORD, status: "expired" as const };
    const gate = gateWith(lapsed);
    expect(await seekApproval(gate, HELD)).toEqual({ kind: "held", record: lapsed });
    expect(gate.sleeps).toBe(1);
  });

  it("holds again when another call used the grant first", async () => {
    const approved = { ...RECORD, status: "approved" as const };
    const gate = gateWith(approved);
    expect(await seekApproval(gate, HELD)).toEqual({ kind: "held", record: approved });
  });

  it("waits no longer than the request is open", async () => {
    const gate = gateWith(RECORD);
    const late = { ...RECORD, expiresAt: "2027-01-04T09:00:02.500Z" };
    gate.approvals.hold = () => Promise.resolve(late);
    expect((await seekApproval(gate, HELD)).kind).toBe("held");
    expect(gate.sleeps).toBe(3);
  });
});
