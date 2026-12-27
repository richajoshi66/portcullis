import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { compilePolicy, type CompiledPolicy } from "../../src/policy/compile.ts";
import { readPolicy } from "../../src/policy/document.ts";
import { classify, evaluate, toCel, type CallFacts } from "../../src/policy/evaluate.ts";

function compiled(text: string, version = 1): CompiledPolicy {
  const result = compilePolicy(text, version);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.issues));
  }
  return result.value;
}

function issuesOf(text: string) {
  const result = compilePolicy(text, 1);
  return result.ok ? [] : result.issues;
}

function facts(overrides: Partial<CallFacts> = {}): CallFacts {
  return {
    principal: { subject: "agent-1", roles: ["reader"] },
    upstream: "notes",
    method: "tools/call",
    target: "notes.search",
    tool: { name: "notes.search", labels: [] },
    args: { query: "plans" },
    session: { labels: [] },
    ...overrides,
  };
}

const SQL_POLICY = `
default: deny
rules:
  - id: block-destructive-sql
    when: tool.name == "db.query" && args.sql.matches("(?i)\\\\b(drop|truncate|alter)\\\\b")
    then: deny
    message: Destructive SQL needs a person.
  - id: admins-anything
    when: "'admin' in principal.roles"
    then: allow
  - id: readers-search
    when: "'reader' in principal.roles && tool.name.startsWith('notes.')"
    then: allow
`;

describe("reading a policy", () => {
  it("accepts a well-formed document and fills the optional fields", () => {
    const read = readPolicy(SQL_POLICY);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.default).toBe("deny");
      expect(read.value.rules[0]).toMatchObject({
        id: "block-destructive-sql",
        then: "deny",
        message: "Destructive SQL needs a person.",
        limit: null,
        key: null,
        description: null,
      });
    }
  });

  it("converts rate-limit periods to milliseconds", () => {
    const read = readPolicy(`
default: allow
rules:
  - id: budget
    when: "true"
    then: rate_limit
    limit: { requests: 30, per: 2m }
    key: principal.subject + tool.name
`);
    expect(read.ok && read.value.rules[0]?.limit).toEqual({ requests: 30, periodMs: 120_000 });
  });

  it.each([
    ["broken YAML", "default: [deny", "YAML"],
    ["a missing default", "rules: []", "default"],
    ["an unknown decision", "default: allow\nrules:\n  - { id: a, when: 'true', then: maybe }", ""],
    ["an unknown field", "default: allow\nrules: []\nextra: 1", ""],
    ["a bad rule id", "default: allow\nrules:\n  - { id: 'Bad Id', when: 'true', then: deny }", ""],
    [
      "a rate limit without a limit",
      "default: allow\nrules:\n  - { id: a, when: 'true', then: rate_limit }",
      "",
    ],
    [
      "a limit on a deny rule",
      "default: allow\nrules:\n  - { id: a, when: 'true', then: deny, limit: { requests: 1, per: 1s } }",
      "rate_limit",
    ],
    [
      "a period over a day",
      "default: allow\nrules:\n  - { id: a, when: 'true', then: rate_limit, limit: { requests: 1, per: 25h } }",
      "24h",
    ],
    [
      "a duplicated rule id",
      "default: allow\nrules:\n  - { id: a, when: 'true', then: deny }\n  - { id: a, when: 'true', then: allow }",
      "duplicate",
    ],
    ["a duplicated key", "default: allow\ndefault: deny\nrules: []", "YAML"],
    ["an alias", "default: allow\nx: &a 1\nrules: []\ny: *a", ""],
  ])("refuses %s", (_name, text, mentions) => {
    const read = readPolicy(text);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.issues.length).toBeGreaterThan(0);
      expect(read.issues.map((issue) => issue.message).join(" ")).toContain(mentions);
    }
  });

  it("refuses an alias even when the schema would allow its target", () => {
    const read = readPolicy("default: &d allow\nrules:\n  - { id: a, when: 'true', then: *d }");
    expect(read.ok).toBe(false);
  });

  it("refuses a policy over 64 KiB before parsing it", () => {
    const read = readPolicy(`default: allow\nrules: []\n# ${"x".repeat(70_000)}`);
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.issues[0]?.message).toContain("at most");
    }
  });
});

describe("compiling a policy", () => {
  it("compiles every condition once and keeps the version", () => {
    const policy = compiled(SQL_POLICY, 7);
    expect(policy.version).toBe(7);
    expect(policy.rules.map((rule) => rule.id)).toEqual([
      "block-destructive-sql",
      "admins-anything",
      "readers-search",
    ]);
  });

  it("refuses a variable the gateway does not bind, naming the rule's path", () => {
    expect(
      issuesOf(
        "default: deny\nrules:\n  - { id: a, when: \"'admin' in principle.roles\", then: allow }",
      ),
    ).toEqual([{ path: "/rules/0/when", message: 'unknown variable "principle"' }]);
  });

  it("refuses an unknown function and a message literal", () => {
    expect(
      issuesOf("default: deny\nrules:\n  - { id: a, when: 'args.sql.shout()', then: deny }"),
    ).toEqual([{ path: "/rules/0/when", message: 'unknown function "shout"' }]);
    expect(
      issuesOf(
        "default: deny\nrules:\n  - { id: a, when: 'google.protobuf.Value{} == args', then: deny }",
      )[0]?.message,
    ).toContain("message literals");
  });

  it("refuses CEL that does not parse, and checks rate-limit keys too", () => {
    expect(
      issuesOf("default: deny\nrules:\n  - { id: a, when: '1 +', then: deny }")[0]?.message,
    ).toMatch(/^CEL: /);
    expect(
      issuesOf(
        "default: deny\nrules:\n  - { id: a, when: 'true', then: rate_limit, limit: { requests: 1, per: 1s }, key: 'who' }",
      ),
    ).toEqual([{ path: "/rules/0/key", message: 'unknown variable "who"' }]);
  });

  it("knows the variables bound inside macros, maps, lists and conditionals", () => {
    const text = `
default: deny
rules:
  - id: a
    when: >
      principal.roles.exists(r, r == "admin") ||
      args.items.all(i, i.size() < 3) ||
      {"k": method}["k"] == "x" ||
      [target, upstream].exists_one(v, v == "notes") ||
      (has(args.mode) ? args.mode : "none") == "safe" ||
      args.text.lowerAscii().contains("x")
    then: allow
`;
    expect(issuesOf(text)).toEqual([]);
  });

  it("passes the document's problems through", () => {
    expect(issuesOf("rules: []").length).toBeGreaterThan(0);
  });
});

describe("evaluating a policy", () => {
  const policy = compiled(SQL_POLICY);

  it("lets the first matching rule decide", () => {
    expect(evaluate(policy, facts())).toEqual({ effect: "allow", rule: "readers-search" });
    expect(
      evaluate(
        policy,
        facts({
          principal: { subject: "root", roles: ["admin"] },
          target: "db.query",
          tool: { name: "db.query", labels: [] },
          args: { sql: "DROP TABLE notes" },
        }),
      ),
    ).toEqual({
      effect: "deny",
      rule: "block-destructive-sql",
      cause: "rule",
      message: "Destructive SQL needs a person.",
    });
  });

  it("falls back to the default when nothing matches", () => {
    expect(evaluate(policy, facts({ principal: { subject: "x", roles: [] } }))).toEqual({
      effect: "deny",
      rule: null,
      cause: "default",
      message: null,
    });
    expect(evaluate(compiled("default: allow\nrules: []"), facts())).toEqual({
      effect: "allow",
      rule: null,
    });
  });

  it("denies when a condition errors or is not a boolean, even for an allow rule", () => {
    const erroring = compiled(
      "default: allow\nrules:\n  - { id: needs-sql, when: 'args.sql == \"x\"', then: allow }",
    );
    expect(evaluate(erroring, facts())).toEqual({
      effect: "deny",
      rule: "needs-sql",
      cause: "error",
      message: null,
    });
    const notBool = compiled(
      "default: allow\nrules:\n  - { id: a-string, when: 'target', then: deny }",
    );
    expect(evaluate(notBool, facts())).toMatchObject({ effect: "deny", cause: "error" });
  });

  it("lets && and || absorb errors the other side settles", () => {
    expect(evaluate(policy, facts({ args: {} }))).toEqual({
      effect: "allow",
      rule: "readers-search",
    });
  });

  it("names a rate-limit bucket by rule and key, defaulting to the caller", () => {
    const limited = compiled(`
default: deny
rules:
  - id: per-caller
    when: tool.name == "notes.search"
    then: rate_limit
    limit: { requests: 2, per: 1m }
  - id: per-tool
    when: tool.name == "notes.delete"
    then: rate_limit
    limit: { requests: 1, per: 1h }
    key: upstream + "/" + tool.name
  - id: bad-key
    when: tool.name == "notes.other"
    then: rate_limit
    limit: { requests: 1, per: 1s }
    key: args.count
`);
    expect(evaluate(limited, facts())).toEqual({
      effect: "rate_limit",
      rule: "per-caller",
      bucket: "per-caller\nagent-1",
      limit: { requests: 2, periodMs: 60_000 },
    });
    expect(
      evaluate(
        limited,
        facts({ target: "notes.delete", tool: { name: "notes.delete", labels: [] } }),
      ),
    ).toMatchObject({ bucket: "per-tool\nnotes/notes.delete" });
    expect(
      evaluate(
        limited,
        facts({
          target: "notes.other",
          tool: { name: "notes.other", labels: [] },
          args: { count: 3 },
        }),
      ),
    ).toMatchObject({ effect: "deny", rule: "bad-key", cause: "error" });
  });

  it("reads JSON arguments as CEL maps and numbers", () => {
    const numeric = compiled(
      "default: deny\nrules:\n  - { id: small, when: 'args.limit <= 10 && args.opts.deep[0] == true', then: allow }",
    );
    expect(evaluate(numeric, facts({ args: { limit: 5, opts: { deep: [true] } } }))).toEqual({
      effect: "allow",
      rule: "small",
    });
    expect(toCel({ a: [{ b: null }] })).toEqual(new Map([["a", [new Map([["b", null]])]]]));
  });

  it("never allows a call whose deciding rule could not read it (fail closed)", async () => {
    const guarded = compiled(
      "default: allow\nrules:\n  - { id: exact, when: 'args.a.b == 1', then: allow }",
    );
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (args) => {
        const verdict = evaluate(guarded, facts({ args }));
        if (verdict.effect === "allow") {
          const a = args["a"];
          expect(typeof a === "object" && a !== null && !Array.isArray(a) && a["b"] === 1).toBe(
            true,
          );
        }
      }),
      { numRuns: 300 },
    );
  });
});

const LABELS = `
default: allow
rules:
  - id: exfiltration-needs-a-human
    when: >
      "external_send" in tool.labels &&
      "untrusted_content" in session.labels && "sensitive_read" in session.labels
    then: deny
classify:
  - id: web-is-untrusted
    when: upstream == "web"
    taints: [untrusted_content]
  - id: mail-sends-out
    when: tool.name == "mail.send"
    labels: [external_send]
  - id: mail-is-private-too
    description: Reading mail brings private data and outside text.
    when: tool.name == "mail.read"
    taints: [sensitive_read, untrusted_content]
`;

describe("classifying calls", () => {
  const about = (tool: string, upstream = "mail") => ({
    principal: { subject: "agent-1", roles: [] },
    upstream,
    method: "tools/call",
    target: tool,
    tool: { name: tool },
    args: {},
  });

  it("reads classify entries, which are optional", () => {
    const read = readPolicy(LABELS);
    expect(read.ok && read.value.classify[2]).toEqual({
      id: "mail-is-private-too",
      description: "Reading mail brings private data and outside text.",
      when: 'tool.name == "mail.read"',
      labels: [],
      taints: ["sensitive_read", "untrusted_content"],
    });
    expect(compiled("default: deny\nrules: []\n").classify).toEqual([]);
  });

  it("refuses entries without labels or taints, bad label names, and repeated ids", () => {
    expect(issuesOf("default: deny\nrules: []\nclassify:\n  - { id: a, when: 'true' }\n")).toEqual([
      { path: "/classify/0", message: "an entry needs labels, taints or both" },
    ]);
    expect(
      issuesOf(
        "default: deny\nrules: []\nclassify:\n  - { id: a, when: 'true', labels: [Bad-Label] }\n",
      ),
    ).toMatchObject([{ path: "/classify/0/labels/0" }]);
    expect(
      issuesOf(
        "default: deny\nrules: []\nclassify:\n  - { id: a, when: 'true', taints: [x] }\n  - { id: a, when: 'true', taints: [y] }\n",
      ),
    ).toEqual([{ path: "/classify/1/id", message: 'duplicate classify id "a"' }]);
  });

  it("refuses a classify condition that reads the session", () => {
    expect(
      issuesOf(
        "default: deny\nrules: []\nclassify:\n  - { id: a, when: '\"x\" in session.labels', taints: [y] }\n",
      ),
    ).toEqual([{ path: "/classify/0/when", message: 'unknown variable "session"' }]);
  });

  it("applies every matching entry, not just the first", () => {
    const policy = compiled(LABELS);
    expect(classify(policy, about("mail.send", "web"))).toEqual({
      ok: true,
      labels: ["external_send"],
      taints: ["untrusted_content"],
    });
    expect(classify(policy, about("mail.read"))).toEqual({
      ok: true,
      labels: [],
      taints: ["sensitive_read", "untrusted_content"],
    });
    expect(classify(policy, about("notes.search"))).toEqual({ ok: true, labels: [], taints: [] });
  });

  it("fails the whole classification when an entry errors or is not a boolean", () => {
    const erring = compiled(
      "default: allow\nrules: []\nclassify:\n  - { id: fine, when: 'true', taints: [a] }\n  - { id: broken, when: 'args.missing == 1', taints: [b] }\n",
    );
    expect(classify(erring, about("x"))).toEqual({ ok: false, entry: "broken" });
    const notBool = compiled(
      "default: allow\nrules: []\nclassify:\n  - { id: odd, when: '1', labels: [a] }\n",
    );
    expect(classify(notBool, about("x"))).toEqual({ ok: false, entry: "odd" });
  });

  it("lets rules combine the call's labels with the session's", () => {
    const policy = compiled(LABELS);
    const send = facts({ tool: { name: "mail.send", labels: ["external_send"] } });
    expect(evaluate(policy, send)).toEqual({ effect: "allow", rule: null });
    expect(evaluate(policy, { ...send, session: { labels: ["untrusted_content"] } })).toEqual({
      effect: "allow",
      rule: null,
    });
    expect(
      evaluate(policy, { ...send, session: { labels: ["sensitive_read", "untrusted_content"] } }),
    ).toMatchObject({ effect: "deny", rule: "exfiltration-needs-a-human", cause: "rule" });
  });
});

describe("approval rules", () => {
  it("default to a ten-minute timeout and accept up to a day", () => {
    const policy = compiled(
      "default: deny\nrules:\n  - { id: ask, when: 'true', then: require_approval }\n  - { id: slow, when: 'true', then: require_approval, timeout: 24h }\n",
    );
    expect(policy.rules.map((rule) => rule.timeoutMs)).toEqual([600_000, 86_400_000]);
    expect(evaluate(policy, facts())).toEqual({
      effect: "require_approval",
      rule: "ask",
      timeoutMs: 600_000,
      message: null,
    });
    expect(
      compiled("default: deny\nrules:\n  - { id: a, when: 'true', then: allow }\n").rules[0]
        ?.timeoutMs,
    ).toBeNull();
  });

  it("refuse a timeout on other rules, or longer than a day", () => {
    expect(
      issuesOf("default: deny\nrules:\n  - { id: a, when: 'true', then: deny, timeout: 5m }\n"),
    ).toEqual([
      {
        path: "/rules/0",
        message: "timeout belongs only to rules whose decision is require_approval",
      },
    ]);
    expect(
      issuesOf(
        "default: deny\nrules:\n  - { id: a, when: 'true', then: require_approval, timeout: 25h }\n",
      ),
    ).toEqual([{ path: "/rules/0/timeout", message: "an approval timeout is at most 24h" }]);
  });
});
