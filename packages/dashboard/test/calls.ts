import type { Call } from "../src/api/types.ts";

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
