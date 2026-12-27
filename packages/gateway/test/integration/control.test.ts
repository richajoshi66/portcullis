import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createApp } from "../../src/app.ts";
import { appendEvents } from "../../src/audit/writer.ts";
import type { AuditEvent } from "../../src/audit/event.ts";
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

function events(n: number): AuditEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    v: 1,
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
