/**
 * Policy, schema checks and rate limits, end to end: the official MCP client calls a real SDK
 * server through the gateway, in both protocol eras.
 */
import { describe, expect, it } from "vitest";

import { MODERN_REVISION } from "../../src/protocol/mcp.ts";
import { testDeps, type TestDeps } from "../support/deps.ts";
import { connect, gateway, type Era } from "../support/gateway.ts";
import { token, TEST_PUBLIC_URL } from "../support/tokens.ts";
import { demoUpstream } from "../support/upstream.ts";

const POLICY = `
default: deny
rules:
  - id: no-deleting
    when: tool.name == "notes.delete"
    then: deny
    message: Deleting notes needs a person.
  - id: search-budget
    when: tool.name == "notes.search"
    then: rate_limit
    limit: { requests: 2, per: 1m }
  - id: read-public
    when: method == "resources/read" && target.startsWith("public://")
    then: allow
`;

function textOf(result: { content?: unknown }): string {
  const content = result.content as { type: string; text?: string }[] | undefined;
  return content?.map((part) => part.text ?? "").join("") ?? "";
}

function callsSeen(upstream: ReturnType<typeof demoUpstream>, tool: string): number {
  return upstream.seen.filter(
    (request) => request.body.includes('"tools/call"') && request.body.includes(`"${tool}"`),
  ).length;
}

describe.each<Era>(["modern", "legacy"])("policy with a %s-era client", (era) => {
  const setup = async (policy: string | null = POLICY) => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch, {}, { policy });
    const { fetchThrough, settle } = gateway(deps);
    const client = await connect(era, fetchThrough, await token());
    return { upstream, deps, client, settle };
  };

  it("pins the tools the agent lists, each by a hash of its whole definition", async () => {
    const { deps, client } = await setup();
    await client.listTools();
    await client.close();
    const tools = await deps.catalog.list("notes", null);
    expect(tools.map((tool) => tool.name).sort()).toEqual(["notes.delete", "notes.search"]);
    expect(tools[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(tools.every((tool) => tool.status === "active")).toBe(true);
  });

  it("answers a denied call as a tool error the model can read, without reaching the server", async () => {
    const { upstream, deps, client, settle } = await setup();
    await client.listTools();
    const result = await client.callTool({ name: "notes.delete", arguments: { id: "n1" } });
    await client.close();
    await settle();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      'Portcullis denied this call (rule "no-deleting"): Deleting notes needs a person.',
    );
    expect(callsSeen(upstream, "notes.delete")).toBe(0);
    expect(deps.events.find((event) => event.tool === "notes.delete")).toMatchObject({
      decision: "deny",
      reason: "rule",
      rule: "no-deleting",
      policyVersion: 1,
      status: 200,
    });
  });

  it("refuses arguments that break the tool's schema before policy runs", async () => {
    const { upstream, deps, client, settle } = await setup();
    await client.listTools();
    const result = await client.callTool({ name: "notes.search", arguments: { query: 42 } });
    await client.close();
    await settle();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('do not match the input schema of "notes.search"');
    expect(textOf(result)).toContain("/query");
    expect(callsSeen(upstream, "notes.search")).toBe(0);
    expect(deps.events.find((event) => event.tool === "notes.search")).toMatchObject({
      decision: "reject",
      reason: "schema",
      policyVersion: null,
    });
  });

  it("refuses a tool the gateway has never seen listed", async () => {
    const { upstream, client } = await setup();
    const result = await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('no definition of the tool "notes.search"');
    expect(callsSeen(upstream, "notes.search")).toBe(0);
  });

  it("rate-limits per caller, and lets calls through again once the bucket refills", async () => {
    const { upstream, deps, client, settle } = await setup();
    await client.listTools();
    const call = () => client.callTool({ name: "notes.search", arguments: { query: "q" } });
    expect((await call()).isError).toBeFalsy();
    expect((await call()).isError).toBeFalsy();
    const limited = await call();
    expect(limited.isError).toBe(true);
    expect(textOf(limited)).toBe(
      'Portcullis rate-limited this call (rule "search-budget"). Try again in 30 s.',
    );
    deps.advance(30_000);
    expect((await call()).isError).toBeFalsy();
    await client.close();
    await settle();
    expect(callsSeen(upstream, "notes.search")).toBe(3);
    expect(
      deps.events.filter((event) => event.tool === "notes.search").map((event) => event.decision),
    ).toEqual(["allow", "allow", "rate_limited", "allow"]);
    expect([...deps.rateLimit.buckets.keys()]).toEqual(["search-budget\nagent-1"]);
  });

  it("denies every call when no policy is set", async () => {
    const { client, deps, settle } = await setup(null);
    await client.listTools();
    const result = await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    await client.close();
    await settle();
    expect(textOf(result)).toBe("Portcullis denied this call: no policy is set.");
    expect(deps.events.find((event) => event.tool === "notes.search")).toMatchObject({
      decision: "deny",
      reason: "no-policy",
    });
  });
});

describe("policy outside tool calls", () => {
  const post = async (deps: TestDeps, body: Record<string, unknown>, name: string) => {
    const { fetchThrough, settle } = gateway(deps);
    const response = await fetchThrough(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await token()}`,
        "mcp-protocol-version": MODERN_REVISION,
        "mcp-method": String(body["method"]),
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        ...body,
        params: {
          ...(body["params"] as object),
          _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_REVISION },
        },
      }),
    });
    await settle();
    return response;
  };

  it("answers a denied resource read with a JSON-RPC error naming the rule", async () => {
    const forwarded: string[] = [];
    const deps = testDeps(
      (request) => {
        forwarded.push(request.url);
        return Promise.resolve(Response.json({ jsonrpc: "2.0", id: 9, result: { contents: [] } }));
      },
      {},
      { policy: POLICY },
    );
    const allowed = await post(
      deps,
      { method: "resources/read", params: { uri: "public://readme" } },
      "public://readme",
    );
    expect(allowed.status).toBe(200);
    const denied = await post(
      deps,
      { method: "resources/read", params: { uri: "file:///etc/passwd" } },
      "file:///etc/passwd",
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32050, message: "Portcullis denied this call: no rule allows it." },
    });
    expect(forwarded).toHaveLength(1);
    expect(deps.events.map((event) => [event.decision, event.reason, event.rule])).toEqual([
      ["allow", null, "read-public"],
      ["deny", "default", null],
    ]);
  });

  it("answers a rate-limited prompt with 429, Retry-After and the rule", async () => {
    const deps = testDeps(
      () => Promise.resolve(Response.json({ jsonrpc: "2.0", id: 9, result: { messages: [] } })),
      {},
      {
        policy:
          "default: deny\nrules:\n  - { id: one-prompt, when: 'method == \"prompts/get\"', then: rate_limit, limit: { requests: 1, per: 1h } }",
      },
    );
    const body = { method: "prompts/get", params: { name: "summary", arguments: { topic: "x" } } };
    expect((await post(deps, body, "summary")).status).toBe(200);
    const limited = await post(deps, body, "summary");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3600");
    expect(await limited.json()).toMatchObject({
      error: { code: -32051, data: { rule: "one-prompt" } },
    });
  });

  it("refuses a named call without its target before deciding anything", async () => {
    const deps = testDeps(() => Promise.reject(new Error("must not be called")));
    const { fetchThrough, settle } = gateway(deps);
    const response = await fetchThrough(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "prompts/get",
        params: { arguments: [] },
      }),
    });
    await settle();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32602 } });
  });
});

describe("learning tools", () => {
  const listRequest = async (deps: TestDeps) => {
    const { fetchThrough, settle } = gateway(deps);
    const response = await fetchThrough(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    await settle();
    return response;
  };
  const LIST = {
    jsonrpc: "2.0",
    id: 1,
    result: { tools: [{ name: "a", inputSchema: { type: "object" } }] },
  };

  it("reads an event stream only until the answer, even if the server keeps it open", async () => {
    let cancelled = false;
    const deps = testDeps(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `: keep-alive\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n` +
                `event: message\nid: 7\ndata: ${JSON.stringify(LIST)}\n\n`,
            ),
          );
        },
        cancel() {
          cancelled = true;
        },
      });
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
    });
    const response = await listRequest(deps);
    expect(await response.text()).toBe(
      `data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n` +
        `id: 7\ndata: ${JSON.stringify(LIST)}\n\n`,
    );
    expect(cancelled).toBe(true);
    expect(deps.catalog.tools.has("notes\na")).toBe(true);
  });

  it("refuses a tool list larger than the body limit", async () => {
    const big = {
      ...LIST,
      result: {
        tools: [{ name: "a", inputSchema: { type: "object", description: "x".repeat(4000) } }],
      },
    };
    const deps = testDeps(() => Promise.resolve(Response.json(big)), { MAX_BODY_BYTES: "2048" });
    const response = await listRequest(deps);
    expect(response.status).toBe(502);
    expect(deps.catalog.tools.size).toBe(0);
  });

  it("answers with an error, not an unchecked list, when the catalog cannot be written", async () => {
    const deps = testDeps(() => Promise.resolve(Response.json(LIST)));
    deps.catalog.record = () => Promise.reject(new Error("D1 unavailable"));
    const response = await listRequest(deps);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      id: 1,
      error: { message: "The tool list could not be checked" },
    });
  });

  it("shows only well-formed tools, keeping the rest of the answer", async () => {
    const answer = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [{ name: "a", inputSchema: { type: "object" } }, { name: "no-schema" }, "junk"],
        nextCursor: "page-2",
      },
    };
    const deps = testDeps(() => Promise.resolve(Response.json(answer)));
    const response = await listRequest(deps);
    expect(await response.json()).toEqual({
      ...answer,
      result: { ...answer.result, tools: [answer.result.tools[0]] },
    });
  });

  it("passes on answers it cannot read as a tool list unchanged", async () => {
    const deps = testDeps(() =>
      Promise.resolve(
        new Response("not json", { headers: { "content-type": "application/json" } }),
      ),
    );
    const response = await listRequest(deps);
    expect(await response.text()).toBe("not json");
    expect(deps.catalog.tools.size).toBe(0);
  });
});

describe("the policy in force", () => {
  it("keeps an isolate's copy for the cache lifetime, then picks up a new version", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch, { CACHE_SECONDS: "15" });
    const { fetchThrough } = gateway(deps);
    const client = await connect("modern", fetchThrough, await token());
    await client.listTools();
    const call = () => client.callTool({ name: "notes.search", arguments: { query: "q" } });
    expect((await call()).isError).toBeFalsy();
    await deps.policies.save({
      source: "default: deny\nrules: []\n",
      digest: "1".repeat(64),
      createdAt: "2027-01-04T09:00:00.000Z",
      createdBy: "elsewhere",
    });
    expect((await call()).isError).toBeFalsy();
    deps.advance(15_000);
    expect(textOf(await call())).toBe("Portcullis denied this call: no rule allows it.");
    await client.close();
  });

  it("denies every call when the stored policy no longer compiles", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(
      upstream.fetch,
      {},
      { policy: "default: allow\nrules:\n  - { id: a, when: 'nope', then: allow }" },
    );
    const { fetchThrough, settle } = gateway(deps);
    const client = await connect("modern", fetchThrough, await token());
    await client.listTools();
    const result = await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    await client.close();
    await settle();
    expect(textOf(result)).toBe(
      "Portcullis denied this call: the policy in force could not be loaded.",
    );
    expect(deps.events.at(-1)).toMatchObject({ reason: "policy-invalid", policyVersion: 1 });
  });

  it("caches catalog hits but always rechecks misses", async () => {
    const upstream = demoUpstream();
    const deps = testDeps(upstream.fetch, { CACHE_SECONDS: "15" });
    const { fetchThrough } = gateway(deps);
    const client = await connect("modern", fetchThrough, await token());
    expect(
      (await client.callTool({ name: "notes.search", arguments: { query: "q" } })).isError,
    ).toBe(true);
    await client.listTools();
    const before = deps.catalog.lookups;
    await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    await client.callTool({ name: "notes.search", arguments: { query: "q" } });
    expect(deps.catalog.lookups - before).toBe(1);
    await client.close();
  });
});
