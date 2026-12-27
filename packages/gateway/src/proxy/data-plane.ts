/**
 * The proxied MCP endpoint, `/mcp/{upstream}`.
 *
 * Milestone 1 lifecycle: authenticate, read the body within a size limit, parse and check it
 * against its headers, forward, stream the answer back, and audit every authenticated request
 * through the queue. The policy engine slots in between parsing and forwarding (milestone 2).
 */
import { sha256Hex, canonicalJson } from "../audit/chain.ts";
import type { AuditEvent, Decision } from "../audit/event.ts";
import { AuthError, type Principal } from "../auth/token.ts";
import { jsonRpcError, problem, requestIdFor } from "../core/http.ts";
import { log } from "../core/log.ts";
import {
  ErrorCode,
  parseMessage,
  readToolCall,
  type McpMessage,
  type ProtocolError,
} from "../protocol/mcp.ts";
import { isUpstreamName, type UpstreamConfig } from "../config.ts";
import type { Deps } from "../deps.ts";
import { forward } from "./forward.ts";

type Background = (work: Promise<unknown>) => void;

interface Context {
  readonly deps: Deps;
  readonly upstreamName: string;
  readonly requestId: string;
  readonly started: number;
  readonly background: Background;
}

export function resourceUri(publicUrl: URL, upstreamName: string): string {
  return new URL(`/mcp/${upstreamName}`, publicUrl).toString();
}

export function resourceMetadataUrl(publicUrl: URL, upstreamName: string): string {
  return new URL(`/.well-known/oauth-protected-resource/mcp/${upstreamName}`, publicUrl).toString();
}

class BodyTooLarge extends Error {}

/** Read the body as text, refusing more than `limit` bytes without buffering the excess. */
async function readLimited(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > limit) {
    throw new BodyTooLarge();
  }
  if (request.body === null) {
    return "";
  }
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function rpcSummary(message: McpMessage | null): AuditEvent["rpc"] {
  if (message === null) {
    return { kind: "unparsed", method: null, id: null };
  }
  if (message.kind === "response") {
    return { kind: "response", method: null, id: String(message.id) };
  }
  return {
    kind: message.kind,
    method: message.method,
    id: message.kind === "request" ? String(message.id) : null,
  };
}

interface Outcome {
  readonly principal: Principal;
  readonly message: McpMessage | null;
  readonly httpKind?: string;
  readonly tool: {
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  } | null;
  readonly decision: Decision;
  readonly reason: string | null;
  readonly status: number;
}

async function record(context: Context, outcome: Outcome): Promise<void> {
  const { deps } = context;
  const event: AuditEvent = {
    v: 1,
    id: deps.newId(),
    at: new Date(deps.clock()).toISOString(),
    requestId: context.requestId,
    principal: outcome.principal.subject,
    upstream: isUpstreamName(context.upstreamName) ? context.upstreamName : "(invalid)",
    era: outcome.message?.era ?? null,
    revision: outcome.message?.revision ?? null,
    rpc:
      outcome.httpKind === undefined
        ? rpcSummary(outcome.message)
        : { kind: outcome.httpKind, method: null, id: null },
    tool: outcome.tool?.name ?? null,
    argKeys: outcome.tool === null ? [] : Object.keys(outcome.tool.arguments).sort(),
    argsDigest:
      outcome.tool === null ? null : await sha256Hex(canonicalJson(outcome.tool.arguments)),
    decision: outcome.decision,
    reason: outcome.reason,
    status: outcome.status,
    latencyMs: Math.max(0, deps.clock() - context.started),
  };
  await deps.audit(event);
}

function audit(context: Context, outcome: Outcome): void {
  context.background(
    record(context, outcome).catch((error: unknown) => {
      // The request has already been answered; losing its record is logged, never silent.
      log("error", "audit event not queued", {
        requestId: context.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }),
  );
}

function unauthorized(context: Context, failure: AuthError): Response {
  const metadata = resourceMetadataUrl(context.deps.config.publicUrl, context.upstreamName);
  const challenge =
    failure.reason === "missing"
      ? `Bearer resource_metadata="${metadata}"`
      : `Bearer resource_metadata="${metadata}", error="invalid_token"`;
  return problem(401, "unauthorized", failure.message, context.requestId, {
    "www-authenticate": challenge,
  });
}

function reject(
  context: Context,
  principal: Principal,
  message: McpMessage | null,
  error: ProtocolError,
): Response {
  audit(context, {
    principal,
    message,
    tool: null,
    decision: "reject",
    reason: `protocol:${String(error.code)}`,
    status: error.status,
  });
  return jsonRpcError(error, context.requestId);
}

function upstreamUnreachable(context: Context, error: unknown): Response {
  log("warn", "upstream unreachable", {
    requestId: context.requestId,
    upstream: context.upstreamName,
    error: error instanceof Error ? error.name : "unknown",
  });
  return jsonRpcError(
    {
      status: 502,
      code: ErrorCode.InternalError,
      message: "The upstream server could not be reached",
      id: null,
    },
    context.requestId,
  );
}

export async function handleMcp(
  deps: Deps,
  upstreamName: string,
  request: Request,
  background: Background,
): Promise<Response> {
  const context: Context = {
    deps,
    upstreamName,
    requestId: requestIdFor(request.headers.get("x-request-id"), deps.newId),
    started: deps.clock(),
    background,
  };

  let principal: Principal;
  try {
    principal = await deps.authenticate(request.headers.get("authorization"), [
      resourceUri(deps.config.publicUrl, upstreamName),
    ]);
  } catch (error) {
    if (error instanceof AuthError) {
      return unauthorized(context, error);
    }
    throw error;
  }

  const upstream = deps.config.upstreams.get(upstreamName);
  if (upstream === undefined) {
    audit(context, {
      principal,
      message: null,
      tool: null,
      decision: "reject",
      reason: "unknown-upstream",
      status: 404,
    });
    return jsonRpcError(
      { status: 404, code: ErrorCode.InvalidRequest, message: "Unknown upstream", id: null },
      context.requestId,
    );
  }

  if (request.method === "GET" || request.method === "DELETE") {
    // 2025-era only: the server-to-client stream and session termination. No body to inspect.
    return forwardAndAudit(context, {
      upstream,
      request,
      principal,
      message: null,
      tool: null,
      httpKind: request.method === "GET" ? "stream" : "session-end",
      body: null,
    });
  }
  if (request.method !== "POST") {
    audit(context, {
      principal,
      message: null,
      httpKind: "other-method",
      tool: null,
      decision: "reject",
      reason: "method-not-allowed",
      status: 405,
    });
    return problem(
      405,
      "method_not_allowed",
      "use POST, or GET and DELETE for 2025-era sessions",
      context.requestId,
      {
        allow: "POST, GET, DELETE",
      },
    );
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    return reject(context, principal, null, {
      status: 415,
      code: ErrorCode.InvalidRequest,
      message: "Unsupported media type: send application/json",
      id: null,
    });
  }

  let body: string;
  try {
    body = await readLimited(request, deps.config.maxBodyBytes);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return reject(context, principal, null, {
        status: 413,
        code: ErrorCode.InvalidRequest,
        message: "The request body is too large",
        id: null,
      });
    }
    throw error;
  }

  const parsed = parseMessage(body, (name) => request.headers.get(name));
  if (!parsed.ok) {
    return reject(context, principal, null, parsed.error);
  }
  const { message } = parsed;
  let tool: Outcome["tool"] = null;
  if (message.kind === "request" && message.method === "tools/call") {
    const call = readToolCall(message);
    if (!call.ok) {
      return reject(context, principal, message, call.error);
    }
    tool = call.call;
  }
  return forwardAndAudit(context, {
    upstream,
    request,
    principal,
    message,
    tool,
    httpKind: undefined,
    body,
  });
}

interface Pass {
  readonly upstream: UpstreamConfig;
  readonly request: Request;
  readonly principal: Principal;
  readonly message: McpMessage | null;
  readonly tool: Outcome["tool"];
  /** For body-less 2025-era GET and DELETE: what the request was. */
  readonly httpKind: string | undefined;
  readonly body: string | null;
}

async function forwardAndAudit(context: Context, pass: Pass): Promise<Response> {
  const { upstream, request, principal, message, tool, httpKind, body } = pass;
  const method = request.method === "GET" ? "GET" : request.method === "DELETE" ? "DELETE" : "POST";
  let response: Response;
  try {
    ({ response } = await forward(
      context.deps.fetcher,
      upstream,
      { method, headers: request.headers, body, signal: request.signal },
      context.requestId,
      context.deps.clock,
    ));
  } catch (error) {
    audit(context, {
      principal,
      message,
      tool,
      decision: "allow",
      reason: "upstream-unreachable",
      status: 502,
      ...(httpKind === undefined ? {} : { httpKind }),
    });
    return upstreamUnreachable(context, error);
  }
  audit(context, {
    principal,
    message,
    tool,
    decision: "allow",
    reason: null,
    status: response.status,
    ...(httpKind === undefined ? {} : { httpKind }),
  });
  return response;
}
