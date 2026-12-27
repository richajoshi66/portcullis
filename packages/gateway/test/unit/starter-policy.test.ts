import { describe, expect, it } from "vitest";

import starter from "../../policies/starter.yaml?raw";
import { compilePolicy } from "../../src/policy/compile.ts";
import { evaluate, type CallFacts } from "../../src/policy/evaluate.ts";

const call = (roles: string[], tool: string, args: Record<string, unknown> = {}): CallFacts => ({
  principal: { subject: "agent-1", roles },
  upstream: "demo",
  method: "tools/call",
  target: tool,
  tool: { name: tool, labels: [] },
  args,
});

describe("the starter policy", () => {
  const compiled = compilePolicy(starter, 1);

  it("compiles", () => {
    expect(compiled.ok ? [] : compiled.issues).toEqual([]);
  });

  it("decides the cases its comments promise", () => {
    if (!compiled.ok) {
      return;
    }
    const decide = (facts: CallFacts) => {
      const verdict = evaluate(compiled.value, facts);
      return [verdict.effect, verdict.rule];
    };
    expect(decide(call(["portcullis:admin"], "db.query", { sql: "drop table t" }))).toEqual([
      "deny",
      "block-destructive-sql",
    ]);
    expect(decide(call(["portcullis:admin"], "db.query", { sql: "select 1" }))).toEqual([
      "allow",
      "admins-anything",
    ]);
    expect(decide(call(["agent"], "notes.search"))).toEqual(["rate_limit", "search-budget"]);
    expect(decide(call(["agent"], "notes.get"))).toEqual(["allow", "agents-read-only"]);
    expect(decide(call(["agent"], "notes.delete"))).toEqual(["deny", null]);
    expect(
      decide({
        ...call(["portcullis:admin"], ""),
        method: "resources/read",
        target: "file:///etc/passwd",
        tool: { name: "", labels: [] },
      }),
    ).toEqual(["deny", "no-local-files"]);
  });
});
