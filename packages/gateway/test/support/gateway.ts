/** The app in an execution context, and an official MCP client connected through it. */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";

import { createApp } from "../../src/app.ts";
import { MODERN_REVISION } from "../../src/protocol/mcp.ts";
import type { TestDeps } from "./deps.ts";
import { TEST_PUBLIC_URL } from "./tokens.ts";

export type Era = "modern" | "legacy";
export type FetchThrough = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function gateway(deps: TestDeps) {
  const app = createApp(deps);
  const contexts: ExecutionContext[] = [];
  const fetchThrough: FetchThrough = async (input, init) => {
    const ctx = createExecutionContext();
    contexts.push(ctx);
    return app.fetch(new Request(input, init), {}, ctx);
  };
  const settle = async () => {
    await Promise.all(contexts.map((ctx) => waitOnExecutionContext(ctx)));
  };
  return { fetchThrough, settle };
}

export async function connect(
  era: Era,
  fetchThrough: FetchThrough,
  bearer: string,
  headers: Readonly<Record<string, string>> = {},
) {
  const client = new Client(
    { name: "test-agent", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: MODERN_REVISION } } } : {},
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      fetch: fetchThrough,
      requestInit: { headers: { authorization: `Bearer ${bearer}`, ...headers } },
    }),
  );
  return client;
}
