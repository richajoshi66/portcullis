import { link, type AuditRecord } from "@portcullis/gateway/audit-chain";
import { describe, expect, it } from "vitest";

import { parseRoles } from "../src/dry-run.ts";
import { run, type Io } from "../src/main.ts";
import { SourceError } from "../src/verify-audit.ts";

function event(tool: string, decision: string, fields: Record<string, unknown> = {}) {
  return {
    type: "call",
    id: `e-${tool}-${decision}`,
    at: "2027-01-04T09:00:00.000Z",
    principal: "agent-1",
    upstream: "demo",
    rpc: { method: "tools/call" },
    tool,
    argKeys: [],
    session: "s1",
    decision,
    rule: "agents",
    policyVersion: 3,
    ...fields,
  };
}

async function chain(events: readonly object[]): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  for (const payload of events) {
    const last = records.at(-1);
    records.push(
      await link(last === undefined ? null : { seq: last.seq, hash: last.hash }, payload),
    );
  }
  return records;
}

const jsonl = (records: readonly AuditRecord[]) =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

const CANDIDATE = `
default: deny
rules:
  - id: no-deleting
    when: tool.name.endsWith(".delete")
    then: deny
  - id: agents
    when: "'agent' in principal.roles"
    then: allow
`;

function io(files: Record<string, string>, overrides: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = {
    env: {},
    fetch: () => Promise.reject(new TypeError("no network in this test")),
    readText: (path) =>
      path in files
        ? Promise.resolve(files[path] ?? "")
        : Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" })),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...overrides,
  };
  return { io: value, out, err };
}

async function traffic(): Promise<string> {
  return jsonl(
    await chain([
      event("notes.search", "allow"),
      event("notes.delete", "allow"),
      { type: "denied_auth", id: "x" },
    ]),
  );
}

describe("policy dry-run", () => {
  it("prints what the candidate would decide differently", async () => {
    const t = io({
      "r.jsonl": await traffic(),
      "p.yaml": CANDIDATE,
      "roles.json": JSON.stringify({ "agent-1": ["agent"] }),
    });
    const argv = ["policy", "dry-run", "--policy", "p.yaml", "--file", "r.jsonl"];
    expect(await run([...argv, "--roles", "roles.json"], t.io)).toBe(0);
    const report = JSON.parse(t.out.join("")) as Record<string, unknown>;
    expect(report).toMatchObject({ calls: 2, changed: 1, undecidable: 0, withoutRoles: [] });
    expect(report["matrix"]).toEqual({ allow: { allow: 1, deny: 1 } });

    const strict = io({ "r.jsonl": await traffic(), "p.yaml": CANDIDATE });
    expect(await run([...argv, "--fail-on-change"], strict.io)).toBe(1);
    expect(JSON.parse(strict.out.join(""))).toMatchObject({ withoutRoles: ["agent-1"] });
  });

  it("exits 0 with --fail-on-change when nothing would change", async () => {
    const t = io({
      "r.jsonl": jsonl(await chain([event("notes.search", "allow")])),
      "p.yaml": CANDIDATE,
      "roles.json": JSON.stringify({ "agent-1": ["agent"] }),
    });
    const argv = ["policy", "dry-run", "--policy", "p.yaml", "--file", "r.jsonl"];
    expect(await run([...argv, "--roles", "roles.json", "--fail-on-change"], t.io)).toBe(0);
  });

  it("reads the gateway's own records with the admin token", async () => {
    const records = await chain([event("notes.delete", "allow")]);
    const seen: string[] = [];
    const t = io(
      { "p.yaml": CANDIDATE },
      {
        env: { PORTCULLIS_TOKEN: "t0ken" },
        fetch: (url) => {
          seen.push(url);
          return Promise.resolve(new Response(JSON.stringify({ records })));
        },
      },
    );
    const argv = ["policy", "dry-run", "--policy", "p.yaml", "--url", "https://gw.example"];
    expect(await run(argv, t.io)).toBe(0);
    expect(JSON.parse(t.out.join(""))).toMatchObject({ calls: 1, changed: 1 });
    expect(seen).toEqual(["https://gw.example/api/audit/records?after=0&limit=500"]);

    const anonymous = io({ "p.yaml": CANDIDATE });
    expect(await run(argv, anonymous.io)).toBe(2);
    expect(anonymous.err.join("")).toContain("PORTCULLIS_TOKEN");
  });

  it("exits 2 for a policy that does not compile, unreadable input or bad usage", async () => {
    const records = await traffic();
    const broken = io({
      "r.jsonl": records,
      "p.yaml": "default: deny\nrules:\n  - id: x\n    when: '(('\n    then: allow\n",
    });
    expect(
      await run(["policy", "dry-run", "--policy", "p.yaml", "--file", "r.jsonl"], broken.io),
    ).toBe(2);
    expect(broken.err.join("")).toContain("does not compile");

    const missing = io({ "p.yaml": CANDIDATE });
    expect(
      await run(["policy", "dry-run", "--policy", "p.yaml", "--file", "r.jsonl"], missing.io),
    ).toBe(2);
    expect(missing.err.join("")).toContain("could not read the records");

    const badRoles = io({ "r.jsonl": records, "p.yaml": CANDIDATE, "roles.json": "[]" });
    const withRoles = [
      "policy",
      "dry-run",
      "--policy",
      "p.yaml",
      "--file",
      "r.jsonl",
      "--roles",
      "roles.json",
    ];
    expect(await run(withRoles, badRoles.io)).toBe(2);

    for (const argv of [
      ["policy", "dry-run", "--file", "r.jsonl"],
      ["policy", "dry-run", "--policy", "p.yaml"],
      [
        "policy",
        "dry-run",
        "--policy",
        "p.yaml",
        "--file",
        "r.jsonl",
        "--url",
        "https://gw.example",
      ],
      ["policy", "lint", "--policy", "p.yaml", "--file", "r.jsonl"],
    ]) {
      const t = io({});
      expect(await run(argv, t.io)).toBe(2);
      expect(t.err.join("")).toContain("usage");
    }
  });

  it("rejects a record whose payload is not JSON", async () => {
    const [record] = await chain([event("notes.search", "allow")]);
    const t = io({
      "r.jsonl": JSON.stringify({ ...record, payload: "{not json" }) + "\n",
      "p.yaml": CANDIDATE,
    });
    expect(await run(["policy", "dry-run", "--policy", "p.yaml", "--file", "r.jsonl"], t.io)).toBe(
      2,
    );
    expect(t.err.join("")).toContain("not JSON");
  });
});

describe("the roles file", () => {
  it("maps callers to their roles", () => {
    expect(parseRoles('{"agent-1": ["agent"], "ops": []}')).toEqual({
      "agent-1": ["agent"],
      ops: [],
    });
    expect(() => parseRoles("{")).toThrow(SourceError);
    expect(() => parseRoles('{"a": "agent"}')).toThrow(SourceError);
    expect(() => parseRoles('{"a": [1]}')).toThrow(SourceError);
    expect(() => parseRoles("null")).toThrow(SourceError);
  });
});
