/**
 * The proxied MCP endpoint, `/mcp/{upstream}`.
 *
 * Lifecycle: authenticate, read the body within a size limit, parse and check it against its
 * headers, decide named calls (catalog, schema, policy, rate limit; `gate/decide.ts`), forward,
 * learn tools from `tools/list` answers, and audit every authenticated request through the queue.
 */
import { sha256Hex, canonicalJson } from "../audit/chain.ts";
import type { CallEvent, Decision } from "../audit/event.ts";
import { AuthError, type Principal } from "../auth/token.ts";
import { jsonRpcError, problem, requestIdFor } from "../core/http.ts";
import { log } from "../core/log.ts";
import { decide, type Gate, type Refused } from "../gate/decide.ts";
import {
  ErrorCode,
  parseMessage,
  readNamedCall,
  type JsonRpcId,
  type McpMessage,
  type ProtocolError,
} from "../protocol/mcp.ts";
import { SseReader } from "../protocol/sse.ts";
import { readToolList, type ListedTool } from "../protocol/tools.ts";
import { isUpstreamName, type UpstreamConfig } from "../config.ts";
import type { Deps } from "../deps.ts";
import { forward } from "./forward.ts";

type Background = (work: Promise<unknown>) => void;

interface Context {
  readonly deps: Deps;
  readonly gate: Gate;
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

function rpcSummary(message: McpMessage | null): CallEvent["rpc"] {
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
  readonly policyVersion?: number | null;
  readonly rule?: string | null;
  readonly status: number;
}

async function record(context: Context, outcome: Outcome): Promise<void> {
  const { deps } = context;
  const event: CallEvent = {
    v: 1,
    type: "call",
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
    policyVersion: outcome.policyVersion ?? null,
    rule: outcome.rule ?? null,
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
  gate: Gate,
  upstreamName: string,
  request: Request,
  background: Background,
): Promise<Response> {
  const context: Context = {
    deps,
    gate,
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
  const named = readNamedCall(message);
  if (!named.ok) {
    return reject(context, principal, message, named.error);
  }
  const call = named.call;
  const tool =
    call?.method === "tools/call" ? { name: call.target, arguments: call.arguments } : null;
  let policy: { policyVersion: number; rule: string | null } | null = null;
  if (call !== null) {
    const outcome = await decide(gate, principal, upstreamName, call);
    if (!outcome.pass) {
      audit(context, {
        principal,
        message,
        tool,
        decision: outcome.decision,
        reason: outcome.reason,
        policyVersion: outcome.policyVersion,
        rule: outcome.rule,
        status: refusalStatus(call.method, outcome),
      });
      return refusal(context, message, call.method, outcome);
    }
    policy = { policyVersion: outcome.policyVersion, rule: outcome.rule };
  }
  return forwardAndAudit(context, {
    upstream,
    request,
    principal,
    message,
    tool,
    httpKind: undefined,
    body,
    policy,
  });
}

function refusalStatus(method: string, outcome: Refused): number {
  if (method === "tools/call") {
    return 200;
  }
  return outcome.decision === "rate_limited" ? 429 : outcome.decision === "deny" ? 403 : 400;
}

/**
 * A refused tool call is answered as a tool result with `isError: true`, so the model reads why
 * and can change course (MCP 2025-11-25 returns input-validation failures the same way). Other
 * methods have no result shape for that, so they get a JSON-RPC error.
 */
function refusal(
  context: Context,
  message: McpMessage,
  method: string,
  outcome: Refused,
): Response {
  const id = message.kind === "notification" ? null : message.id;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-request-id": context.requestId,
  };
  if (outcome.retryAfterSeconds !== null) {
    headers["retry-after"] = String(outcome.retryAfterSeconds);
  }
  if (method === "tools/call") {
    const body = {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: outcome.message }],
        isError: true,
        // 2026-07-28 results must say they are complete; earlier revisions have no such field.
        ...(message.era === "modern" ? { resultType: "complete" } : {}),
      },
    };
    return new Response(JSON.stringify(body), { status: 200, headers });
  }
  const code = outcome.decision === "rate_limited" ? ErrorCode.RateLimited : ErrorCode.PolicyDenied;
  const error =
    outcome.rule === null
      ? { code, message: outcome.message }
      : { code, message: outcome.message, data: { rule: outcome.rule } };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error }), {
    status: refusalStatus(method, outcome),
    headers,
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
  /** The policy version and rule that let a named call through. */
  readonly policy?: { readonly policyVersion: number; readonly rule: string | null } | null;
}

async function forwardAndAudit(context: Context, pass: Pass): Promise<Response> {
  const { upstream, request, principal, message, tool, httpKind, body } = pass;
  const decided = pass.policy ?? {};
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
      ...decided,
      status: 502,
      ...(httpKind === undefined ? {} : { httpKind }),
    });
    return upstreamUnreachable(context, error);
  }
  if (message?.kind === "request" && message.method === "tools/list" && response.status === 200) {
    response = await learnTools(context, message.id, response);
  }
  audit(context, {
    principal,
    message,
    tool,
    decision: "allow",
    reason: null,
    ...decided,
    status: response.status,
    ...(httpKind === undefined ? {} : { httpKind }),
  });
  return response;
}

/**
 * Read a `tools/list` answer, record its tools in the catalog, and hand the same bytes on. A
 * JSON answer is read whole; an event stream is read until the answer arrives, since a 2025-era
 * server may keep the stream open after it. Either way the size limit applies.
 */
async function learnTools(context: Context, id: JsonRpcId, response: Response): Promise<Response> {
  const limit = context.deps.config.maxBodyBytes;
  const isStream = response.headers.get("content-type")?.startsWith("text/event-stream") === true;
  const reader = response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  if (reader === undefined) {
    return response;
  }
  const decoder = new TextDecoder();
  const sse = new SseReader();
  let text = "";
  let size = 0;
  let tools: readonly ListedTool[] | null = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      log("warn", "tool list too large to inspect", { requestId: context.requestId, limit });
      return jsonRpcError(
        {
          status: 502,
          code: ErrorCode.InternalError,
          message: "The tool list is too large to inspect",
          id,
        },
        context.requestId,
      );
    }
    const chunk = decoder.decode(value, { stream: true });
    text += chunk;
    if (isStream) {
      for (const data of sse.push(chunk)) {
        tools ??= readToolList(parseJson(data), id);
      }
      if (tools !== null) {
        await reader.cancel();
        break;
      }
    }
  }
  if (!isStream) {
    text += decoder.decode();
    tools = readToolList(parseJson(text), id);
  }
  if (tools !== null) {
    try {
      await context.gate.catalog.observe(context.upstreamName, tools);
    } catch (error) {
      // The agent still gets its list; calls to tools the catalog lacks are refused as unknown.
      log("error", "tool catalog not updated", {
        requestId: context.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return new Response(text, { status: response.status, headers: response.headers });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
