/**
 * Forwarding to an upstream MCP server: the only outbound HTTP the gateway makes for a tool
 * call (rule `fetch-only-in-forward`).
 *
 * Headers pass through an allowlist in both directions. The caller's `Authorization` never
 * reaches the upstream: the gateway presents its own credential for that server, or none.
 * Response bodies stream straight back, so an SSE response is not buffered.
 */
import type { UpstreamConfig } from "../config.ts";

export type Fetcher = (request: Request) => Promise<Response>;

const REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  // 2025-era sessions: an opaque value the upstream issues, passed through, never interpreted.
  "mcp-session-id",
  "last-event-id",
];
const REQUEST_HEADER_PREFIXES = ["mcp-param-"];

const RESPONSE_HEADERS = ["content-type", "cache-control", "mcp-session-id"];

export interface Outbound {
  readonly method: "POST" | "GET" | "DELETE";
  readonly headers: Headers;
  readonly body: string | null;
  readonly signal: AbortSignal | null;
}

export interface Forwarded {
  readonly response: Response;
  /** Milliseconds until the upstream's response headers arrived. */
  readonly upstreamMs: number;
}

function forwardedRequestHeaders(incoming: Headers, upstream: UpstreamConfig): Headers {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase();
    if (
      REQUEST_HEADERS.includes(lower) ||
      REQUEST_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
    ) {
      headers.set(lower, value);
    }
  }
  if (upstream.token !== null) {
    headers.set("authorization", `Bearer ${upstream.token}`);
  }
  return headers;
}

function returnedResponseHeaders(upstreamHeaders: Headers, requestId: string): Headers {
  const headers = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  headers.set("x-request-id", requestId);
  if (headers.get("content-type")?.startsWith("text/event-stream") === true) {
    headers.set("cache-control", "no-cache");
  }
  return headers;
}

/** The upstream's 401 and 403 describe the gateway's credential, not the caller's: they become 502. */
function upstreamStatus(status: number): number {
  return status === 401 || status === 403 ? 502 : status;
}

export async function forward(
  fetcher: Fetcher,
  upstream: UpstreamConfig,
  outbound: Outbound,
  requestId: string,
  now: () => number,
): Promise<Forwarded> {
  const init: RequestInit = {
    method: outbound.method,
    headers: forwardedRequestHeaders(outbound.headers, upstream),
    redirect: "manual",
  };
  if (outbound.body !== null) {
    init.body = outbound.body;
  }
  if (outbound.signal !== null) {
    // A caller that hangs up cancels the upstream request too (2026-07-28: closing a stream is cancellation).
    init.signal = outbound.signal;
  }
  const started = now();
  const upstreamResponse = await fetcher(new Request(upstream.url, init));
  const upstreamMs = now() - started;

  const status = upstreamStatus(upstreamResponse.status);
  if (status !== upstreamResponse.status || (status >= 300 && status < 400)) {
    await upstreamResponse.body?.cancel();
    const body = JSON.stringify({
      error: {
        code: "upstream_refused",
        message: "the upstream server refused the gateway",
        request_id: requestId,
      },
    });
    return {
      response: new Response(body, {
        status: 502,
        headers: { "content-type": "application/json", "x-request-id": requestId },
      }),
      upstreamMs,
    };
  }
  return {
    response: new Response(upstreamResponse.body, {
      status,
      headers: returnedResponseHeaders(upstreamResponse.headers, requestId),
    }),
    upstreamMs,
  };
}
