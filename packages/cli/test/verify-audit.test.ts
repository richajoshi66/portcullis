import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { link, type AuditRecord } from "@portcullis/gateway/audit-chain";
import { describe, expect, it } from "vitest";

import { run, type Io } from "../src/main.ts";
import { SourceError, parseAnchors, parseRecords } from "../src/verify-audit.ts";

async function chain(n: number): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  for (let i = 0; i < n; i += 1) {
    const last = records.at(-1);
    records.push(
      await link(last === undefined ? null : { seq: last.seq, hash: last.hash }, {
        id: `e${String(i)}`,
      }),
    );
  }
  return records;
}

const jsonl = (records: readonly AuditRecord[]) =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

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

describe("verify-audit from files", () => {
  it("exits 0 for an intact chain and prints the report", async () => {
    const records = await chain(3);
    const t = io({
      "r.jsonl": jsonl(records),
      "a.json": JSON.stringify({
        anchors: [{ date: "2027-01-04", seq: 2, hash: records[1]?.hash }],
      }),
    });
    expect(await run(["verify-audit", "--file", "r.jsonl", "--anchors", "a.json"], t.io)).toBe(0);
    expect(JSON.parse(t.out.join(""))).toMatchObject({ ok: true, records: 3, anchorsChecked: 1 });
  });

  it("exits 1 and names the first break when a record was edited", async () => {
    const records = await chain(3);
    const edited = records.map((r) => (r.seq === 2 ? { ...r, payload: '{"id":"forged"}' } : r));
    const t = io({ "r.jsonl": jsonl(edited) });
    expect(await run(["verify-audit", "--file", "r.jsonl"], t.io)).toBe(1);
    expect(JSON.parse(t.out.join(""))).toMatchObject({
      ok: false,
      firstBreak: { seq: 2, reason: "hash" },
    });
  });

  it("exits 2 for a file that is missing or is not a chain", async () => {
    expect(await run(["verify-audit", "--file", "missing.jsonl"], io({}).io)).toBe(2);
    expect(
      await run(["verify-audit", "--file", "bad.jsonl"], io({ "bad.jsonl": "{nope}\n" }).io),
    ).toBe(2);
  });
});

describe("verify-audit from the gateway", () => {
  it("pages through the control plane with the token from the environment", async () => {
    const records = await chain(3);
    const calls: { url: string; auth: string | null }[] = [];
    const fetch = (url: string, init: RequestInit) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization") });
      const u = new URL(url);
      if (u.pathname === "/api/audit/anchors") {
        return Promise.resolve(Response.json({ anchors: [] }));
      }
      const after = Number(u.searchParams.get("after"));
      const page = records.filter((r) => r.seq > after).slice(0, 2);
      return Promise.resolve(
        Response.json({ records: page, next: page.length === 2 ? page.at(-1)?.seq : null }),
      );
    };
    const t = io({}, { env: { PORTCULLIS_TOKEN: "admin-token" }, fetch });
    expect(await run(["verify-audit", "--url", "https://gw.test"], t.io)).toBe(0);
    expect(JSON.parse(t.out.join(""))).toMatchObject({ ok: true, records: 3 });
    expect(calls.map((c) => new URL(c.url).search)).toContain("?after=2&limit=500");
    expect(calls.every((c) => c.auth === "Bearer admin-token")).toBe(true);
  });

  it("exits 2 without a token, on a refused request, and on a malformed page", async () => {
    expect(await run(["verify-audit", "--url", "https://gw.test"], io({}).io)).toBe(2);
    const refused = () => Promise.resolve(new Response("no", { status: 403 }));
    expect(
      await run(
        ["verify-audit", "--url", "https://gw.test"],
        io({}, { env: { PORTCULLIS_TOKEN: "t" }, fetch: refused }).io,
      ),
    ).toBe(2);
    const odd = () => Promise.resolve(Response.json({ records: [{ nope: 1 }] }));
    expect(
      await run(
        ["verify-audit", "--url", "https://gw.test"],
        io({}, { env: { PORTCULLIS_TOKEN: "t" }, fetch: odd }).io,
      ),
    ).toBe(2);
    const notAList = () => Promise.resolve(Response.json({ records: "x" }));
    expect(
      await run(
        ["verify-audit", "--url", "https://gw.test"],
        io({}, { env: { PORTCULLIS_TOKEN: "t" }, fetch: notAList }).io,
      ),
    ).toBe(2);
  });

  it("lets an unexpected failure surface instead of reporting it as a bad chain", async () => {
    const broken = () => Promise.reject(new Error("bug"));
    await expect(
      run(
        ["verify-audit", "--url", "https://gw.test"],
        io({}, { env: { PORTCULLIS_TOKEN: "t" }, fetch: broken }).io,
      ),
    ).rejects.toThrow("bug");
  });
});

describe("usage", () => {
  it.each([
    [[]],
    [["verify-audit"]],
    [["verify-audit", "--url", "u", "--file", "f"]],
    [["other"]],
    [["verify-audit", "--bogus"]],
  ])("exits 2 for %j", async (argv) => {
    const t = io({});
    expect(await run(argv, t.io)).toBe(2);
    expect(t.err.join("")).toContain("usage");
  });

  it("parses anchors as a bare list or wrapped, and refuses anything else", () => {
    const anchor = { date: "d", seq: 1, hash: "h" };
    expect(parseAnchors(JSON.stringify([anchor]))).toEqual([anchor]);
    expect(parseAnchors(JSON.stringify({ anchors: [anchor] }))).toEqual([anchor]);
    expect(() => parseAnchors("{")).toThrow(SourceError);
    expect(() => parseAnchors(JSON.stringify({ anchors: [{ date: 1 }] }))).toThrow(SourceError);
    expect(() => parseRecords('{"seq":1}')).toThrow("not an audit record");
    expect(parseRecords("\n\n")).toEqual([]);
    expect(() => parseRecords("5")).toThrow("not an audit record");
    expect(() => parseAnchors("[5]")).toThrow(SourceError);
  });
});

describe("the installed command", () => {
  it("runs under plain Node, reading TypeScript without a build step", async () => {
    const dir = await mkdtemp(join(tmpdir(), "portcullis-cli-"));
    try {
      const file = join(dir, "records.jsonl");
      await writeFile(file, jsonl(await chain(2)));
      const { stdout } = await promisify(execFile)(process.execPath, [
        join(import.meta.dirname, "../src/main.ts"),
        "verify-audit",
        "--file",
        file,
      ]);
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, records: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
