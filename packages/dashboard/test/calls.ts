import type { Approval, Call, Tool } from "../src/api/types.ts";

export function call(seq: number, overrides: Partial<Call> = {}): Call {
  return {
    seq,
    id: `e${String(seq)}`,
    at: `2027-01-04T09:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    principal: "agent-1",
    upstream: "notes",
    method: "tools/call",
    tool: "notes.search",
    decision: "allow",
    reason: null,
    rule: "readers",
    policyVersion: 3,
    status: 200,
    latencyMs: 12,
    ...overrides,
  };
}

export function approval(id: string, overrides: Partial<Approval> = {}): Approval {
  return {
    id,
    status: "pending",
    principal: "agent-1",
    session: "s1",
    upstream: "mail",
    method: "tools/call",
    target: "mail.send",
    argKeys: ["to", "body"],
    arguments: { to: "someone@example.test", body: "hello" },
    rule: "ask-before-mail",
    reason: "mail leaves the building",
    labels: ["sends-outside"],
    sessionLabels: ["untrusted"],
    createdAt: "2027-01-04T09:00:00.000Z",
    expiresAt: "2027-01-04T09:10:00.000Z",
    ...overrides,
  };
}

export function tool(name: string, overrides: Partial<Tool> = {}): Tool {
  return {
    upstream: "notes",
    name,
    status: "active",
    hash: `${name}-hash-1-aaaaaaaa`,
    definition: { name, description: "Search notes." },
    firstSeen: "2027-01-04T08:00:00.000Z",
    lastSeen: "2027-01-04T09:00:00.000Z",
    changedAt: null,
    ...overrides,
  };
}
