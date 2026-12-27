/** The milestone 2 adapters against real local bindings: D1 for policies and tools, a Durable Object for buckets. */
import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import worker from "../../src/index.ts";
import { D1PolicyStore } from "../../src/ports/cloudflare/d1-policy-store.ts";
import { D1ToolCatalog } from "../../src/ports/cloudflare/d1-tool-catalog.ts";
import { durableRateLimiter } from "../../src/ports/cloudflare/rate-limiter.ts";
import { durableSessions } from "../../src/ports/cloudflare/session-store.ts";
import { SEEN_GRAIN_MS } from "../../src/policy/session.ts";
import { token } from "../support/tokens.ts";

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM policies"),
    env.DB.prepare("DELETE FROM tools"),
    env.DB.prepare("DELETE FROM tool_versions"),
  ]);
});

const tool = (name: string, version: string) => ({
  upstream: "demo",
  name,
  hash: version.repeat(64),
  definition: { name, description: `the ${name} tool, version ${version}`, inputSchema: {} },
});

describe("the D1 policy store", () => {
  it("numbers versions upwards and serves the newest", async () => {
    const store = new D1PolicyStore(env.DB);
    expect(await store.latest()).toBeNull();
    const first = await store.save({
      source: "default: deny\nrules: []\n",
      digest: "1".repeat(64),
      createdAt: "2027-01-04T09:00:00.000Z",
      createdBy: "admin-1",
    });
    const second = await store.save({
      ...first,
      source: "default: allow\nrules: []\n",
      digest: "2".repeat(64),
    });
    expect(second.version).toBeGreaterThan(first.version);
    expect(await store.latest()).toEqual(second);
  });

  it("refuses a digest that is not a SHA-256", async () => {
    const store = new D1PolicyStore(env.DB);
    await expect(
      store.save({ source: "x", digest: "short", createdAt: "t", createdBy: "a" }),
    ).rejects.toThrow();
  });
});

describe("the D1 tool catalog", () => {
  const DAY1 = "2027-01-04T09:00:00.000Z";
  const DAY2 = "2027-01-05T09:00:00.000Z";
  const DAY3 = "2027-01-06T09:00:00.000Z";

  it("pins each tool on first sight and refreshes it while the definition holds", async () => {
    const catalog = new D1ToolCatalog(env.DB);
    const first = await catalog.record("demo", [tool("search", "a"), tool("delete", "a")], DAY1);
    expect(first.map((entry) => [entry.name, entry.status])).toEqual([
      ["delete", "active"],
      ["search", "active"],
    ]);
    await catalog.record("demo", [tool("search", "a")], DAY2);
    expect(await catalog.find("demo", "search")).toEqual({
      upstream: "demo",
      name: "search",
      status: "active",
      hash: "a".repeat(64),
      definition: tool("search", "a").definition,
      firstSeen: DAY1,
      lastSeen: DAY2,
      changedAt: null,
    });
    expect(await catalog.find("demo", "missing")).toBeNull();
    expect(await catalog.list("other", null)).toEqual([]);
    expect(await catalog.list(null, null)).toHaveLength(2);
    expect(await catalog.record("demo", [], DAY3)).toEqual([]);
  });

  it("quarantines a changed tool, keeps the pinned definition, and remembers every version", async () => {
    const catalog = new D1ToolCatalog(env.DB);
    await catalog.record("demo", [tool("search", "a"), tool("delete", "a")], DAY1);
    const changed = await catalog.record("demo", [tool("search", "b"), tool("delete", "a")], DAY2);
    expect(changed.find((entry) => entry.name === "search")).toMatchObject({
      status: "quarantined",
      hash: "a".repeat(64),
      definition: tool("search", "a").definition,
      changedAt: DAY2,
    });
    // Seeing the pinned definition again, or a third one, keeps it quarantined since day 2.
    await catalog.record("demo", [tool("search", "a")], DAY3);
    await catalog.record("demo", [tool("search", "c")], DAY3);
    expect(await catalog.find("demo", "search")).toMatchObject({
      status: "quarantined",
      changedAt: DAY2,
      lastSeen: DAY3,
    });
    expect((await catalog.list(null, "quarantined")).map((entry) => entry.name)).toEqual([
      "search",
    ]);
    expect((await catalog.list("demo", "active")).map((entry) => entry.name)).toEqual(["delete"]);
    expect((await catalog.versions("demo", "search")).map((version) => version.hash)).toEqual([
      "a".repeat(64),
      "b".repeat(64),
      "c".repeat(64),
    ]);
  });

  it("pins the first of two entries with one name, and quarantines on the second", async () => {
    const catalog = new D1ToolCatalog(env.DB);
    const [entry] = await catalog.record("demo", [tool("search", "a"), tool("search", "b")], DAY1);
    expect(entry).toMatchObject({ status: "quarantined", hash: "a".repeat(64) });
  });

  it("approves only a version it has seen, and pins it", async () => {
    const catalog = new D1ToolCatalog(env.DB);
    await catalog.record("demo", [tool("search", "a")], DAY1);
    await catalog.record("demo", [tool("search", "b")], DAY2);
    expect(await catalog.approve("demo", "search", "f".repeat(64))).toBeNull();
    expect(await catalog.approve("demo", "missing", "b".repeat(64))).toBeNull();
    expect(await catalog.approve("demo", "search", "b".repeat(64))).toMatchObject({
      status: "active",
      hash: "b".repeat(64),
      definition: tool("search", "b").definition,
      changedAt: null,
    });
    const [again] = await catalog.record("demo", [tool("search", "b")], DAY3);
    expect(again?.status).toBe("active");
  });
});

describe("the session store", () => {
  const HOUR = 3_600_000;

  it("grows one session's labels from concurrent answers without losing any", async () => {
    const sessions = durableSessions(env.SESSIONS);
    const key = `agent-1\n${crypto.randomUUID()}`;
    expect(await sessions.labels(key, HOUR)).toEqual([]);
    await Promise.all([
      sessions.taint(key, ["untrusted_content"], HOUR),
      sessions.taint(key, ["sensitive_read"], HOUR),
      sessions.taint(key, ["untrusted_content", "x"], HOUR),
    ]);
    expect(await sessions.labels(key, HOUR)).toEqual(["sensitive_read", "untrusted_content", "x"]);
    expect(await sessions.labels(`${key}-other`, HOUR)).toEqual([]);
  });

  it("keeps a live session at its alarm and deletes an expired one", async () => {
    const sessions = durableSessions(env.SESSIONS);
    const key = `agent-1\n${crypto.randomUUID()}`;
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(key));
    await sessions.taint(key, ["a"], HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await sessions.labels(key, HOUR)).toEqual(["a"]);
    // An idle window already over: the next call starts afresh and the alarm clears storage.
    expect(await sessions.labels(key, -SEEN_GRAIN_MS - 10_000)).toEqual([]);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const left = await runInDurableObject(
      stub,
      async (_instance, state) => (await state.storage.list()).size,
    );
    expect(left).toBe(0);
  });
});

describe("the rate limiter", () => {
  it("counts one bucket across callers and keeps buckets apart", async () => {
    const limit = durableRateLimiter(env.RATE_LIMITER);
    const hourly = { requests: 2, periodMs: 3_600_000 };
    const bucket = `rule\nagent-${crypto.randomUUID()}`;
    const results = await Promise.all([
      limit(bucket, hourly),
      limit(bucket, hourly),
      limit(bucket, hourly),
    ]);
    expect(results.filter((result) => result.allowed)).toHaveLength(2);
    const refused = results.find((result) => !result.allowed);
    expect(refused?.retryAfterMs).toBeGreaterThan(1_700_000);
    expect((await limit(`rule\nsomeone-else-${crypto.randomUUID()}`, hourly)).allowed).toBe(true);
  });
});

describe("the worker with a policy", () => {
  it("reports no policy, then stores one through the control plane in D1", async () => {
    const admin = await token({ roles: ["portcullis:admin"], audience: "http://localhost:8787" });
    const request = (
      method: string,
      body?: string,
    ): Request<unknown, IncomingRequestCfProperties> =>
      new Request("http://localhost:8787/api/policies", {
        method,
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/yaml" },
        ...(body === undefined ? {} : { body }),
      });
    let ctx = createExecutionContext();
    expect((await worker.fetch(request("GET"), env, ctx)).status).toBe(404);
    ctx = createExecutionContext();
    const put = await worker.fetch(request("PUT", "default: deny\nrules: []\n"), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(put.status).toBe(201);
    const row = await env.DB.prepare("SELECT created_by FROM policies").first<{
      created_by: string;
    }>();
    expect(row?.created_by).toBe("agent-1");
  });
});
