/** The milestone 2 adapters against real local bindings: D1 for policies and tools, a Durable Object for buckets. */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import worker from "../../src/index.ts";
import { D1PolicyStore } from "../../src/ports/cloudflare/d1-policy-store.ts";
import { D1ToolCatalog } from "../../src/ports/cloudflare/d1-tool-catalog.ts";
import { durableRateLimiter } from "../../src/ports/cloudflare/rate-limiter.ts";
import { token } from "../support/tokens.ts";

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM policies"), env.DB.prepare("DELETE FROM tools")]);
});

const tool = (name: string, schemaHash: string) => ({
  upstream: "demo",
  name,
  title: null,
  description: `the ${name} tool`,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  schemaHash,
  descriptionHash: "d".repeat(64),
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
  it("inserts tools, refreshes them in place, and keeps when each was first seen", async () => {
    const catalog = new D1ToolCatalog(env.DB);
    await catalog.record(
      [tool("search", "a".repeat(64)), tool("delete", "a".repeat(64))],
      "2027-01-04T09:00:00.000Z",
    );
    await catalog.record([tool("search", "b".repeat(64))], "2027-01-05T09:00:00.000Z");
    expect(await catalog.find("demo", "search")).toEqual({
      ...tool("search", "b".repeat(64)),
      firstSeen: "2027-01-04T09:00:00.000Z",
      lastSeen: "2027-01-05T09:00:00.000Z",
    });
    expect(await catalog.find("demo", "missing")).toBeNull();
    expect((await catalog.list("demo")).map((entry) => entry.name)).toEqual(["delete", "search"]);
    expect(await catalog.list("other")).toEqual([]);
    expect(await catalog.list(null)).toHaveLength(2);
    await catalog.record([], "2027-01-06T09:00:00.000Z");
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
