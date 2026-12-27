/**
 * The official MCP client talks to a real SDK server through the gateway, in both protocol
 * eras, inside the Workers runtime. This is the transparency claim: what the agent sees through
 * the gateway is what it would see without it, and nothing of the caller's credential leaks.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createApp } from "../../src/app.ts";
import { MODERN_REVISION } from "../../src/protocol/mcp.ts";
import { testDeps, type TestDeps } from "../support/deps.ts";
import { token, TEST_PUBLIC_URL } from "../support/tokens.ts";
import { demoUpstream } from "../support/upstream.ts";

type Era = "modern" | "legacy";

function gateway(deps: TestDeps) {
  const app = createApp(deps);
  const contexts: ExecutionContext[] = [];
  const fetchThrough = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const ctx = createExecutionContext();
    contexts.push(ctx);
    return app.fetch(new Request(input, init), {}, ctx);
  };
  const settle = async () => {
    await Promise.all(contexts.map((ctx) => waitOnExecutionContext(ctx)));
  };
  return { fetchThrough, settle };
}

async function connect(
  era: Era,
  fetchThrough: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  bearer: string,
) {
  const client = new Client(
    { name: "test-agent", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: MODERN_REVISION } } } : {},
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      fetch: fetchThrough,
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  return client;
}

describe.each<Era>(["modern", "legacy"])("the gateway with a %s-era client", (era) => {
  it("lists and calls tools exactly as the upstream answers them", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch);
    const { fetchThrough, settle } = gateway(deps);
    const client = await connect(era, fetchThrough, await token());

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(["notes.delete", "notes.search"]);
    const result = await client.callTool({
      name: "notes.search",
      arguments: { query: "quarterly plan" },
    });
    expect(result.content).toEqual([{ type: "text", text: "found 1 note for quarterly plan" }]);
    await client.close();
    await settle();

    const call = deps.events.find((event) => event.tool === "notes.search");
    expect(call).toMatchObject({
      principal: "agent-1",
      upstream: "notes",
      era,
      rpc: { kind: "request", method: "tools/call" },
      argKeys: ["query"],
      decision: "allow",
      status: 200,
    });
    expect(call?.argsDigest).toMatch(/^[0-9a-f]{64}$/);
    // The argument value never reaches the audit record.
    expect(JSON.stringify(deps.events)).not.toContain("quarterly plan");
  });

  it("replaces the caller's token with the gateway's own credential upstream", async () => {
    const upstream = demoUpstream();
    const { fetchThrough } = gateway(testDeps(upstream.fetch));
    const bearer = await token();
    const client = await connect(era, fetchThrough, bearer);
    await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    await client.close();

    expect(upstream.seen.length).toBeGreaterThan(0);
    for (const request of upstream.seen) {
      expect(request.headers["authorization"]).toBe("Bearer upstream-credential");
      expect(JSON.stringify(request.headers)).not.toContain(bearer);
    }
  });
});

describe("the data plane", () => {
  const post = async (
    deps: TestDeps,
    init: { body?: string; headers?: Record<string, string>; path?: string; method?: string },
  ) => {
    const { fetchThrough, settle } = gateway(deps);
    const response = await fetchThrough(new URL(init.path ?? "/mcp/notes", TEST_PUBLIC_URL), {
      method: init.method ?? "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await token()}`,
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    await settle();
    return response;
  };
  const modernCall = (headerName: string) => ({
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "notes.delete",
        arguments: { id: "n1" },
        _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_REVISION },
      },
    }),
    headers: {
      "mcp-protocol-version": MODERN_REVISION,
      "mcp-method": "tools/call",
      "mcp-name": headerName,
    },
  });

  it("refuses a request without a token, pointing at the resource metadata", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await post(deps, { body: "{}", headers: { authorization: "" } });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${TEST_PUBLIC_URL}/.well-known/oauth-protected-resource/mcp/notes"`,
    );
    expect(deps.events).toHaveLength(0);
  });

  it.each([
    ["the wrong issuer", { issuer: "https://elsewhere.test" }],
    ["the wrong audience", { audience: "https://other-gateway.test" }],
    ["the wrong key", { secret: "another-secret-that-is-at-least-32-bytes" }],
    ["an expired token", { expiresIn: "-1m" }],
  ])("refuses a token with %s", async (_label, options) => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await post(deps, {
      body: "{}",
      headers: { authorization: `Bearer ${await token(options)}` },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("accepts a token issued for the upstream's own resource URI", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const bearer = await token({ audience: `${TEST_PUBLIC_URL}/mcp/notes` });
    const response = await post(deps, {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(response.status).not.toBe(401);
  });

  it("refuses a 2026 request whose Mcp-Name disagrees with the tool it calls, and audits the refusal", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch);
    const response = await post(deps, modernCall("notes.search"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ id: 3, error: { code: -32020 } });
    expect(upstream.seen).toHaveLength(0);
    expect(deps.events).toMatchObject([
      { decision: "reject", reason: "protocol:-32020", status: 400 },
    ]);
  });

  it("refuses tools/call params it cannot read before they reach the upstream", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch);
    const response = await post(deps, {
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { arguments: {} },
      }),
    });
    expect(await response.json()).toMatchObject({ id: 9, error: { code: -32602 } });
    expect(upstream.seen).toHaveLength(0);
  });

  it("refuses an unknown upstream, a wrong media type and an oversized body", async () => {
    const deps = testDeps(demoUpstream().fetch, { MAX_BODY_BYTES: "1024" });
    expect((await post(deps, { body: "{}", path: "/mcp/nowhere" })).status).toBe(404);
    expect(
      (await post(deps, { body: "{}", headers: { "content-type": "text/plain" } })).status,
    ).toBe(415);
    const large = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { pad: "x".repeat(2000) },
    });
    expect((await post(deps, { body: large })).status).toBe(413);
    expect((await post(deps, { body: "{}", method: "PUT" })).status).toBe(405);
    expect((await post(deps, { body: "{}", path: "/mcp/Not%20A%20Name" })).status).toBe(404);
    // Every authenticated request leaves a record, refusals included; a path that cannot name
    // an upstream is never echoed into the trail.
    expect(
      deps.events.map(({ upstream, decision, reason, status }) => [
        upstream,
        decision,
        reason,
        status,
      ]),
    ).toEqual([
      ["nowhere", "reject", "unknown-upstream", 404],
      ["notes", "reject", "protocol:-32600", 415],
      ["notes", "reject", "protocol:-32600", 413],
      ["notes", "reject", "method-not-allowed", 405],
      ["(invalid)", "reject", "unknown-upstream", 404],
    ]);
  });

  it("refuses a body whose stream runs past the limit even when it declares no length", async () => {
    const deps = testDeps(demoUpstream().fetch, { MAX_BODY_BYTES: "1024" });
    const app = createApp(deps);
    const chunk = new TextEncoder().encode("x".repeat(600));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const request = new Request(`${TEST_PUBLIC_URL}/mcp/notes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body,
      // @ts-expect-error -- streaming request bodies need duplex in the Fetch standard
      duplex: "half",
    });
    const ctx = createExecutionContext();
    const response = await app.fetch(request, {}, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(413);
  });

  it("answers 502 when the upstream cannot be reached, or refuses the gateway's credential", async () => {
    const down = testDeps(() => Promise.reject(new TypeError("network down")));
    const unreachable = await post(down, {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(unreachable.status).toBe(502);
    expect(down.events).toMatchObject([
      { decision: "allow", reason: "upstream-unreachable", status: 502 },
    ]);

    const refusing = testDeps(() =>
      Promise.resolve(
        new Response("no", {
          status: 401,
          headers: { "www-authenticate": "Bearer realm=upstream" },
        }),
      ),
    );
    const refused = await post(refusing, {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(refused.status).toBe(502);
    expect(refused.headers.get("www-authenticate")).toBeNull();
  });

  it("passes only allowlisted headers each way, keeping an opaque 2025 session id", async () => {
    let forwarded: Headers | undefined;
    const deps = testDeps((request) => {
      forwarded = request.headers;
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "s-1",
            "set-cookie": "a=b",
            server: "upstream",
          },
        }),
      );
    });
    const response = await post(deps, {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      headers: {
        "mcp-session-id": "s-1",
        cookie: "secret=1",
        "x-forwarded-for": "10.0.0.1",
        "mcp-param-region": "eu",
      },
    });
    expect(response.headers.get("mcp-session-id")).toBe("s-1");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("server")).toBeNull();
    expect(forwarded?.get("mcp-session-id")).toBe("s-1");
    expect(forwarded?.get("mcp-param-region")).toBe("eu");
    expect(forwarded?.get("cookie")).toBeNull();
    expect(forwarded?.get("x-forwarded-for")).toBeNull();
  });

  it("forwards 2025-era GET streams and DELETE session ends without a body", async () => {
    const methods: string[] = [];
    const deps = testDeps((request) => {
      methods.push(request.method);
      return Promise.resolve(new Response(null, { status: request.method === "GET" ? 405 : 200 }));
    });
    expect((await post(deps, { method: "GET" })).status).toBe(405);
    expect((await post(deps, { method: "DELETE" })).status).toBe(200);
    expect(methods).toEqual(["GET", "DELETE"]);
    expect(deps.events.map((event) => event.rpc.kind)).toEqual(["stream", "session-end"]);
  });

  it("keeps the caller's request id when it is well formed", async () => {
    const deps = testDeps(demoUpstream().fetch);
    const response = await post(deps, { body: "{", headers: { "x-request-id": "trace-abc-123" } });
    expect(response.headers.get("x-request-id")).toBe("trace-abc-123");
    expect(deps.events[0]?.requestId).toBe("trace-abc-123");
  });
});
