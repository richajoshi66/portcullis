import { describe, expect, it } from "vitest";

import starter from "../../policies/starter.yaml?raw";
import { compilePolicy, type CompiledPolicy } from "../../src/policy/compile.ts";
import { dryRun, recordedCalls, type RecordedCall } from "../../src/policy/dry-run.ts";

function compiled(text: string): CompiledPolicy {
  const result = compilePolicy(text, 2);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.issues));
  }
  return result.value;
}

let next = 0;
function call(target: string, fields: Partial<RecordedCall> = {}): RecordedCall {
  next += 1;
  return {
    id: `e${String(next)}`,
    at: "2027-01-04T09:00:00.000Z",
    principal: "agent-1",
    upstream: "demo",
    method: "tools/call",
    target,
    argKeys: [],
    session: "s1",
    decision: "allow",
    rule: "agents-read-only",
    ...fields,
  };
}

const ROLES = { "agent-1": ["agent"] };

describe("a policy dry run", () => {
  it("decides each recorded call again and counts what would change", () => {
    const candidate = compiled(`
default: deny
rules:
  - id: no-deleting
    when: tool.name.endsWith(".delete")
    then: deny
  - id: agents
    when: "'agent' in principal.roles"
    then: allow
`);
    const report = dryRun(
      candidate,
      [call("notes.search"), call("notes.delete"), call("notes.write", { decision: "deny" })],
      ROLES,
    );
    expect(report.calls).toBe(3);
    expect(report.changed).toBe(2);
    expect(report.matrix).toEqual({ allow: { allow: 1, deny: 1 }, deny: { allow: 1 } });
    expect(
      report.examples.map((row) => [row.call.target, row.before, row.after, row.rule]),
    ).toEqual([
      ["notes.delete", "allow", "deny", "no-deleting"],
      ["notes.write", "deny", "allow", "agents"],
    ]);
    expect(report.withoutRoles).toEqual([]);
  });

  it("replays sessions with the candidate's own taints", () => {
    const candidate = compiled(`
default: allow
rules:
  - id: no-send-after-web
    when: '"untrusted" in session.labels && tool.name == "mail.send"'
    then: require_approval
classify:
  - id: web
    when: tool.name == "web.fetch"
    taints: [untrusted]
`);
    const report = dryRun(
      candidate,
      [
        call("mail.send", { session: "s1" }),
        call("web.fetch", { session: "s1" }),
        call("mail.send", { session: "s1" }),
        call("mail.send", { session: "s2" }),
        call("mail.send", { session: null, principal: "agent-2" }),
      ],
      ROLES,
    );
    expect(report.matrix).toEqual({ allow: { allow: 4, held: 1 } });
    expect(report.examples).toHaveLength(1);
    expect(report.examples[0]?.call.session).toBe("s1");
    expect(report.withoutRoles).toEqual(["agent-2"]);
  });

  it("calls a decision that needs argument values undecidable instead of guessing", () => {
    // has(args.sql) would quietly be false with an empty map; here it is an unknown.
    const candidate = compiled(starter);
    const report = dryRun(
      candidate,
      [
        call("db.query", { argKeys: ["sql"], decision: "allow" }),
        call("db.query", { argKeys: [], decision: "allow" }),
        // The SQL rule never reaches args for a tool not named "...query": still decidable.
        call("notes.search", { argKeys: ["query"], decision: "allow" }),
      ],
      { "agent-1": ["portcullis:admin"] },
    );
    expect(report.undecidable).toBe(1);
    expect(report.examples[0]).toMatchObject({
      after: "undecidable",
      because: 'the rules up to "admins-anything" read the arguments',
    });
    expect(report.matrix["allow"]).toEqual({ undecidable: 1, allow: 2 });
  });

  it("treats classify entries that need arguments the same way, and errors without arguments as denials", () => {
    const candidate = compiled(`
default: allow
rules:
  - id: broken
    when: tool.name.size() > 0 && tool.name.matches("[")
    then: deny
classify:
  - id: by-argument
    when: has(args.to) && tool.name == "mail.send"
    labels: [send]
`);
    const report = dryRun(
      candidate,
      [call("mail.send", { argKeys: ["to"] }), call("notes.read")],
      ROLES,
    );
    expect(report.examples.map((row) => [row.after, row.because])).toEqual([
      ["undecidable", "a classify entry reads the arguments"],
      ["deny", null],
    ]);
  });

  it("counts a metered call as unchanged, and buckets as not simulated", () => {
    const candidate = compiled(`
default: deny
rules:
  - id: budget
    when: "true"
    then: rate_limit
    limit: { requests: 1, per: 1m }
`);
    const report = dryRun(
      candidate,
      [call("a", { decision: "rate_limited" }), call("b", { decision: "allow" })],
      ROLES,
    );
    expect(report.matrix).toEqual({ rate_limited: { rate_limit: 1 }, allow: { rate_limit: 1 } });
    expect(report.changed).toBe(1);
  });

  it("reads only the calls the policy decided from the audit trail", () => {
    const event = {
      v: 1,
      type: "call",
      id: "e1",
      at: "2027-01-04T09:00:00.000Z",
      principal: "agent-1",
      upstream: "demo",
      rpc: { kind: "request", method: "tools/call", id: "1" },
      tool: "notes.search",
      argKeys: ["query"],
      decision: "allow",
      policyVersion: 3,
      rule: "agents",
      session: null,
    };
    const calls = recordedCalls([
      event,
      { ...event, id: "e2", rpc: { method: "tools/list" } },
      { ...event, id: "e3", policyVersion: null },
      { ...event, id: "e4", decision: "reject" },
      { ...event, id: "e5", tool: null },
      { ...event, id: "e6", rpc: null, argKeys: "x" },
      { type: "policy", id: "p1" },
      "not an event",
    ]);
    // Through an approval request, granted or declined, the policy's own answer was "held".
    const asked = recordedCalls([
      { ...event, id: "g", approval: "ap_1" },
      { ...event, id: "d", decision: "deny", approval: "ap_2" },
      { ...event, id: "n", decision: "deny", approval: null },
    ]);
    expect(asked.map((call) => call.decision)).toEqual(["held", "held", "deny"]);
    expect(calls).toEqual([
      {
        id: "e1",
        at: event.at,
        principal: "agent-1",
        upstream: "demo",
        method: "tools/call",
        target: "notes.search",
        argKeys: ["query"],
        session: null,
        decision: "allow",
        rule: "agents",
      },
    ]);
  });
});
