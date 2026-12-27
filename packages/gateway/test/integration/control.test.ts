import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createApp } from "../../src/app.ts";
import { appendEvents } from "../../src/audit/writer.ts";
import type { CallEvent } from "../../src/audit/event.ts";
import { testDeps, type TestDeps } from "../support/deps.ts";
import { token, TEST_PUBLIC_URL } from "../support/tokens.ts";
import { demoUpstream } from "../support/upstream.ts";

const ADMIN = { roles: ["portcullis:admin"] };

async function get(deps: TestDeps, path: string, bearer: string | null) {
  const app = createApp(deps);
  const headers: Record<string, string> =
    bearer === null ? {} : { authorization: `Bearer ${bearer}` };
  return app.fetch(
    new Request(new URL(path, TEST_PUBLIC_URL), { headers }),
    {},
    createExecutionContext(),
  );
}

/** A listed tool as the catalog receives it; `version` stands in for its hash. */
function listed(name: string, version: string) {
  return {
    upstream: "notes",
    name,
    hash: version.repeat(64),
    definition: { name, description: `version ${version}`, inputSchema: { type: "object" } },
  };
}

function events(n: number): CallEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    v: 1,
    type: "call",
    id: `e${String(i)}`,
    at: "2027-01-04T09:00:00.000Z",
    requestId: `r${String(i)}`,
    principal: "agent-1",
    upstream: "notes",
    era: "modern",
    revision: "2026-07-28",
    rpc: { kind: "request", method: "tools/list", id: String(i) },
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
    latencyMs: 1,
  }));
}

describe("the control plane", () => {
  it("needs a token, and the admin role", async () => {
    const deps = testDeps(demoUpstream().fetch);
    expect((await get(deps, "/api/audit/records", null)).status).toBe(401);
    const forbidden = await get(deps, "/api/audit/records", await token());
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({
      error: { code: "forbidden", request_id: expect.any(String) as string },
    });
  });

  it("pages through records and hands over a cursor", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await appendEvents(deps.store, events(5));
    const bearer = await token(ADMIN);
    const first = await (
      await get(deps, "/api/audit/records?limit=3", bearer)
    ).json<{ records: { seq: number }[]; next: number | null }>();
    expect(first.records.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(first.next).toBe(3);
    const rest = await (
      await get(deps, "/api/audit/records?after=3&limit=3", bearer)
    ).json<{ records: unknown[]; next: number | null }>();
    expect(rest.records).toHaveLength(2);
    expect(rest.next).toBeNull();
  });

  it("verifies a window and lists anchors", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await appendEvents(deps.store, events(3));
    const bearer = await token(ADMIN);
    expect(
      await (await get(deps, "/api/audit/verify?after=1&limit=10", bearer)).json(),
    ).toMatchObject({ ok: true, records: 2 });
    expect(await (await get(deps, "/api/audit/anchors", bearer)).json()).toEqual({ anchors: [] });
  });

  it.each([
    "/api/audit/records?after=-1",
    "/api/audit/records?limit=0",
    "/api/audit/verify?limit=x",
  ])("refuses bad paging parameters: %s", async (path) => {
    const deps = testDeps(demoUpstream().fetch);
    expect((await get(deps, path, await token(ADMIN))).status).toBe(400);
  });
});

describe("the public surface", () => {
  it("publishes protected resource metadata for each upstream", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await get(deps, "/.well-known/oauth-protected-resource/mcp/notes", null);
    expect(await response.json()).toEqual({
      resource: `${TEST_PUBLIC_URL}/mcp/notes`,
      authorization_servers: ["https://issuer.portcullis.local"],
      bearer_methods_supported: ["header"],
      resource_name: "Portcullis: notes",
    });
    expect(
      (await get(deps, "/.well-known/oauth-protected-resource/mcp/nowhere", null)).status,
    ).toBe(404);
  });

  it("answers unknown routes and unexpected failures in the control-plane envelope", async () => {
    expect((await get(testDeps(demoUpstream().fetch), "/nothing-here", null)).status).toBe(404);
    const deps = testDeps(demoUpstream().fetch);
    const failing: TestDeps = { ...deps, authenticate: () => Promise.reject(new Error("boom")) };
    const response = await get(failing, "/api/audit/records", "x");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: "internal_error" } });
  });
});

describe("managing the policy", () => {
  const send = async (
    deps: TestDeps,
    body: string,
    headers: Record<string, string> = { "content-type": "application/yaml" },
    bearer?: string,
  ) => {
    const app = createApp(deps);
    return app.fetch(
      new Request(new URL("/api/policies", TEST_PUBLIC_URL), {
        method: "PUT",
        headers: { authorization: `Bearer ${bearer ?? (await token(ADMIN))}`, ...headers },
        body,
      }),
      {},
      createExecutionContext(),
    );
  };
  const VALID =
    "default: deny\nrules:\n  - { id: readers, when: \"'reader' in principal.roles\", then: allow }\n";

  it("stores a compiled policy as the next version, and audits who changed it", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await send(deps, VALID);
    expect(response.status).toBe(201);
    const body = await response.json<{ version: number; digest: string; createdAt: string }>();
    expect(body.version).toBe(2);
    expect(body.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.policyEvents).toEqual([
      {
        v: 1,
        type: "policy",
        id: expect.any(String) as string,
        at: body.createdAt,
        requestId: expect.any(String) as string,
        principal: "agent-1",
        version: 2,
        digest: body.digest,
      },
    ]);
    const current = await (await get(deps, "/api/policies", await token(ADMIN))).json();
    expect(current).toMatchObject({ version: 2, source: VALID, createdBy: "agent-1" });
  });

  it("refuses a policy that does not compile, listing every problem, and stores nothing", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await send(
      deps,
      "default: deny\nrules:\n  - { id: a, when: 'principle.x', then: allow }\n  - { id: b, when: 'nope()', then: deny }\n",
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_policy", message: "the policy has 2 problem(s)" },
      issues: [
        { path: "/rules/0/when", message: 'unknown variable "principle"' },
        { path: "/rules/1/when", message: 'unknown function "nope"' },
      ],
    });
    expect(deps.policies.versions).toHaveLength(1);
    expect(deps.policyEvents).toEqual([]);
  });

  it("takes effect on this isolate at once, whatever the cache lifetime", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch, { CACHE_SECONDS: "300" });
    const app = createApp(deps);
    const call = async () => {
      const response = await app.fetch(
        new Request(new URL("/mcp/notes", TEST_PUBLIC_URL), {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "x://y" },
          }),
        }),
        {},
        createExecutionContext(),
      );
      return response.status;
    };
    expect(await call()).not.toBe(403);
    const put = await app.fetch(
      new Request(new URL("/api/policies", TEST_PUBLIC_URL), {
        method: "PUT",
        headers: {
          authorization: `Bearer ${await token(ADMIN)}`,
          "content-type": "application/yaml",
        },
        body: "default: deny\nrules: []\n",
      }),
      {},
      createExecutionContext(),
    );
    expect(put.status).toBe(201);
    expect(await call()).toBe(403);
  });

  it("refuses the wrong media type, an oversized policy and a caller without the admin role", async () => {
    const deps = testDeps(demoUpstream().fetch);
    expect((await send(deps, VALID, { "content-type": "application/json" })).status).toBe(415);
    expect((await send(deps, `${VALID}# ${"x".repeat(70_000)}`)).status).toBe(413);
    expect(
      (await send(deps, VALID, { "content-type": "application/yaml" }, await token())).status,
    ).toBe(403);
  });

  it("still stores the policy when its audit event cannot be queued", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const failing = { ...deps, audit: () => Promise.reject(new Error("queue down")) };
    expect((await send(failing, VALID)).status).toBe(201);
    expect(deps.policies.versions).toHaveLength(2);
  });

  it("says when no policy is set", async () => {
    const deps = testDeps(demoUpstream().fetch, {}, { policy: null });
    const response = await get(deps, "/api/policies", await token(ADMIN));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "no_policy" } });
  });

  it("lists the tool catalog, for one upstream or all, and by status", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await deps.catalog.record("notes", [listed("notes.search", "a")], "2027-01-04T09:00:00.000Z");
    const bearer = await token(ADMIN);
    expect(await (await get(deps, "/api/tools?upstream=notes", bearer)).json()).toMatchObject({
      tools: [{ name: "notes.search", status: "active", firstSeen: "2027-01-04T09:00:00.000Z" }],
    });
    expect(await (await get(deps, "/api/tools?upstream=other", bearer)).json()).toEqual({
      tools: [],
    });
    expect(await (await get(deps, "/api/tools", bearer)).json()).toMatchObject({ tools: [{}] });
    expect(await (await get(deps, "/api/tools?status=quarantined", bearer)).json()).toEqual({
      tools: [],
    });
    expect((await get(deps, "/api/tools?status=maybe", bearer)).status).toBe(400);
  });

  it("shows a changed tool's versions, approves one, and audits who did", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await deps.catalog.record("notes", [listed("notes.search", "a")], "2027-01-04T09:00:00.000Z");
    await deps.catalog.record("notes", [listed("notes.search", "b")], "2027-01-05T09:00:00.000Z");
    const bearer = await token(ADMIN);
    const detail = await (await get(deps, "/api/tools/notes/notes.search", bearer)).json();
    expect(detail).toMatchObject({
      tool: { status: "quarantined", hash: "a".repeat(64) },
      versions: [
        { hash: "a".repeat(64) },
        { hash: "b".repeat(64), definition: listed("notes.search", "b").definition },
      ],
    });
    const approve = (path: string, body: unknown) =>
      createApp(deps).fetch(
        new Request(new URL(path, TEST_PUBLIC_URL), {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        {},
        createExecutionContext(),
      );
    expect((await approve("/api/tools/notes/notes.search/approve", { hash: "nope" })).status).toBe(
      400,
    );
    expect(
      (await approve("/api/tools/notes/notes.search/approve", { hash: "f".repeat(64) })).status,
    ).toBe(404);
    expect(
      (await approve("/api/tools/NOT_AN_UPSTREAM/x/approve", { hash: "b".repeat(64) })).status,
    ).toBe(404);
    const approved = await approve("/api/tools/notes/notes.search/approve", {
      hash: "b".repeat(64),
    });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      tool: { status: "active", hash: "b".repeat(64) },
    });
    expect(deps.toolEvents).toEqual([
      expect.objectContaining({
        type: "tool",
        principal: "agent-1",
        upstream: "notes",
        tool: "notes.search",
        hash: "b".repeat(64),
      }),
    ]);
    expect((await get(deps, "/api/tools/notes/missing", bearer)).status).toBe(404);
    expect((await get(deps, "/api/tools/NOT_AN_UPSTREAM/x", bearer)).status).toBe(404);
  });
});

describe("the calls feed", () => {
  const seed = async (deps: TestDeps) => {
    await appendEvents(deps.store, [
      ...events(3),
      { ...events(4)[3]!, decision: "deny" as const, tool: "notes.delete", rule: "no-deleting" },
    ]);
  };

  it("serves the newest calls first, or the ones after a cursor oldest first", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await seed(deps);
    const bearer = await token(ADMIN);
    const newest = await (
      await get(deps, "/api/calls?limit=2", bearer)
    ).json<{ calls: { seq: number }[] }>();
    expect(newest.calls.map((call) => call.seq)).toEqual([4, 3]);
    const after = await (
      await get(deps, "/api/calls?after=2", bearer)
    ).json<{ calls: { seq: number }[] }>();
    expect(after.calls.map((call) => call.seq)).toEqual([3, 4]);
  });

  it("filters by decision, tool, principal and upstream", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await seed(deps);
    const bearer = await token(ADMIN);
    const denied = await (
      await get(
        deps,
        "/api/calls?decision=deny&tool=notes.delete&principal=agent-1&upstream=notes",
        bearer,
      )
    ).json<{ calls: { seq: number; rule: string }[] }>();
    expect(denied.calls).toMatchObject([{ seq: 4, rule: "no-deleting" }]);
    expect(await (await get(deps, "/api/calls?tool=", bearer)).json()).toMatchObject({
      calls: [{}, {}, {}, {}],
    });
  });

  it.each(["/api/calls?after=x", "/api/calls?limit=0", "/api/calls?decision=maybe"])(
    "refuses bad parameters: %s",
    async (path) => {
      const deps = testDeps(demoUpstream().fetch);
      expect((await get(deps, path, await token(ADMIN))).status).toBe(400);
    },
  );

  it("shows one call with its chain record, and 404 for an unknown id", async () => {
    const deps = testDeps(demoUpstream().fetch);
    await seed(deps);
    const bearer = await token(ADMIN);
    const detail = await (
      await get(deps, "/api/calls/e1", bearer)
    ).json<{
      call: { seq: number };
      record: { seq: number; hash: string };
    }>();
    expect(detail.call.seq).toBe(2);
    expect(detail.record.seq).toBe(2);
    expect(detail.record.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await get(deps, "/api/calls/nope", bearer)).status).toBe(404);
  });

  it("needs the admin role", async () => {
    const deps = testDeps(demoUpstream().fetch);
    expect((await get(deps, "/api/calls", await token())).status).toBe(403);
  });
});
