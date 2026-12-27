/** The Worker entry against real local bindings: D1 for the chain, R2 for anchors, the queue. */
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { verifyChain } from "../../src/audit/chain.ts";
import type { AuditEvent, CallEvent } from "../../src/audit/event.ts";
import worker from "../../src/index.ts";
import { D1AuditStore } from "../../src/ports/cloudflare/d1-audit-store.ts";
import { R2AnchorStore } from "../../src/ports/cloudflare/r2-anchor-store.ts";
import { token } from "../support/tokens.ts";

function event(id: string): CallEvent {
  return {
    v: 1,
    type: "call",
    id,
    at: "2027-01-04T09:00:00.000Z",
    requestId: `req-${id}`,
    principal: "agent-1",
    upstream: "demo",
    era: "legacy",
    revision: "2025-11-25",
    rpc: { kind: "request", method: "tools/list", id: "1" },
    tool: null,
    argKeys: [],
    argsDigest: null,
    decision: "allow",
    reason: null,
    policyVersion: null,
    rule: null,
    session: null,
    labels: [],
    sessionLabels: [],
    taints: [],
    approval: null,
    status: 200,
    latencyMs: 2,
  };
}

async function deliver(ids: readonly string[]) {
  const batch = createMessageBatch<AuditEvent>(
    "portcullis-audit",
    ids.map((id, i) => ({
      id: `m${String(i)}`,
      timestamp: new Date(),
      attempts: 1,
      body: event(id),
    })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  await waitOnExecutionContext(ctx);
  return getQueueResult(batch, ctx);
}

// Storage is isolated per test file, not per test: start each test from an empty chain.
beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_chain"),
    env.DB.prepare("DELETE FROM calls"),
  ]);
  const listing = await env.AUDIT_ANCHORS.list({ prefix: "anchors/" });
  await Promise.all(listing.objects.map((object) => env.AUDIT_ANCHORS.delete(object.key)));
});

describe("the worker", () => {
  it("answers health checks", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request("http://gateway.local/health"), env, ctx);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("refuses to serve with an invalid configuration", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("http://gateway.local/health"),
      { ...env, UPSTREAMS: "{" },
      ctx,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "misconfigured" } });
  });

  it("appends queued events to the chain in D1, once each, and acknowledges the batch", async () => {
    const first = await deliver(["a1", "a2", "a3"]);
    expect(first.explicitAcks).toEqual([]);
    expect(first.ackAll).toBe(true);
    await deliver(["a2", "a3", "a4"]);

    const store = new D1AuditStore(env.DB);
    const records = await store.page(0, 100);
    expect(records.map((record) => JSON.parse(record.payload).id)).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
    ]);
    expect(await verifyChain(records)).toMatchObject({ ok: true, records: 4 });
    expect(await store.existing(["a1", "zz"])).toEqual(new Set(["a1"]));
  });

  it("refuses a second record with a taken sequence number at the database", async () => {
    await deliver(["b1"]);
    const store = new D1AuditStore(env.DB);
    const [record] = await store.page(0, 1);
    if (record === undefined) {
      throw new Error("setup");
    }
    await expect(store.append([{ record, eventId: "other", call: null }])).rejects.toThrow();
  });

  it("asks for redelivery when the chain cannot be written", async () => {
    const batch = createMessageBatch<AuditEvent>("portcullis-audit", [
      { id: "m", timestamp: new Date(), attempts: 1, body: event("c1") },
    ]);
    const ctx = createExecutionContext();
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 unavailable");
        },
      } as unknown as D1Database,
    };
    await worker.queue(batch, broken, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryBatch).toMatchObject({ retry: true });
  });

  it("writes the daily anchor to R2 and lists it back", async () => {
    await deliver(["d1", "d2"]);
    const controller = createScheduledController({
      scheduledTime: new Date("2027-01-05T00:05:00Z"),
      cron: "5 0 * * *",
    });
    const ctx = createExecutionContext();
    await worker.scheduled(controller, env, ctx);
    const anchors = await new R2AnchorStore(env.AUDIT_ANCHORS).list();
    expect(anchors).toEqual([
      { date: "2027-01-05", seq: 2, hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string },
    ]);
  });

  it("skips objects in the anchor folder that are not anchors", async () => {
    await env.AUDIT_ANCHORS.put("anchors/junk.json", JSON.stringify({ hello: "world" }));
    await env.AUDIT_ANCHORS.put("anchors/null.json", "null");
    expect(await new R2AnchorStore(env.AUDIT_ANCHORS).list()).toEqual([]);
  });

  it("serves the control plane from D1 for an admin token", async () => {
    await deliver(["e1", "e2"]);
    const ctx = createExecutionContext();
    const bearer = await token({ roles: ["portcullis:admin"], audience: "http://localhost:8787" });
    const response = await worker.fetch(
      new Request("http://localhost:8787/api/audit/verify", {
        headers: { authorization: `Bearer ${bearer}` },
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await response.json()).toMatchObject({ ok: true, records: 2, next: null });
  });

  it("keeps a calls row with each chained call, filterable and in order", async () => {
    const batch = createMessageBatch<AuditEvent>(
      "portcullis-audit",
      [
        { ...event("c1"), decision: "allow" as const, tool: "notes.search" },
        { ...event("c2"), decision: "deny" as const, tool: "notes.delete", rule: "no-deleting" },
        { ...event("c3"), decision: "allow" as const, tool: "notes.search", principal: "agent-2" },
      ].map((body, i) => ({ id: `m${String(i)}`, timestamp: new Date(), attempts: 1, body })),
    );
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    await waitOnExecutionContext(ctx);

    const store = new D1AuditStore(env.DB);
    const query = {
      after: null,
      limit: 10,
      decision: null,
      tool: null,
      principal: null,
      upstream: null,
    };
    expect((await store.calls(query)).map((call) => call.id)).toEqual(["c3", "c2", "c1"]);
    expect((await store.calls({ ...query, after: 1 })).map((call) => call.id)).toEqual([
      "c2",
      "c3",
    ]);
    expect(await store.calls({ ...query, decision: "deny" })).toMatchObject([
      { id: "c2", tool: "notes.delete", rule: "no-deleting", seq: 2 },
    ]);
    expect(
      (
        await store.calls({
          ...query,
          tool: "notes.search",
          principal: "agent-2",
          upstream: "demo",
        })
      ).map((call) => call.id),
    ).toEqual(["c3"]);
    expect((await store.calls({ ...query, limit: 1 })).map((call) => call.id)).toEqual(["c3"]);
    expect(await store.call("c1")).toMatchObject({ seq: 1, principal: "agent-1", latencyMs: 2 });
    expect(await store.call("missing")).toBeNull();
  });
});
