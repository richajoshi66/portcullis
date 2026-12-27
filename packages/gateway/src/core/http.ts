/**
 * Two error shapes. The data plane (`/mcp/*`) answers in JSON-RPC, because MCP clients parse
 * that; the control plane (`/api/*`) uses one envelope with a request id.
 */
import type { JsonRpcId, ProtocolError } from "../protocol/mcp.ts";

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The caller's `X-Request-Id` if it is well formed, otherwise a fresh one. */
export function requestIdFor(header: string | null, newId: () => string): string {
  return header !== null && REQUEST_ID.test(header) ? header : newId();
}

export function jsonRpcError(
  error: ProtocolError,
  requestId: string,
  extra: HeadersInit = {},
): Response {
  const body: { jsonrpc: "2.0"; id: JsonRpcId | null; error: Record<string, unknown> } = {
    jsonrpc: "2.0",
    id: error.id,
    error:
      error.data === undefined
        ? { code: error.code, message: error.message }
        : { code: error.code, message: error.message, data: error.data },
  };
  const headers = new Headers(extra);
  headers.set("content-type", "application/json");
  headers.set("x-request-id", requestId);
  return new Response(JSON.stringify(body), { status: error.status, headers });
}

export function problem(
  status: number,
  code: string,
  message: string,
  requestId: string,
  extra: HeadersInit = {},
): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json");
  headers.set("x-request-id", requestId);
  return new Response(JSON.stringify({ error: { code, message, request_id: requestId } }), {
    status,
    headers,
  });
}
