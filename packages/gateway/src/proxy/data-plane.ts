/**
 * The proxied MCP endpoint, `/mcp/{upstream}`.
 *
 * Lifecycle: authenticate, read the body within a size limit, parse and check it against its
 * headers, decide named calls (catalog, schema, policy, rate limit; `gate/decide.ts`), forward,
 * pin tools from `tools/list` answers and withhold quarantined ones, and audit every authenticated request through the queue.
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
import { encodeEvent, SseReader, type SseEvent } from "../protocol/sse.ts";
import { readToolList, withTools, type ListedTool } from "../protocol/tools.ts";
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
  /** The caller's `Portcullis-Session` value, once read. */
  session: string | null;
}

/** A conversation id the client chooses; it only splits one caller's calls into sessions. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** One session per token subject and conversation id (ids cannot hold the separator). */
function sessionKey(principal: Principal, session: string | null): string {
  return `${principal.subject}\n${session ?? ""}`;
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
  readonly labels?: readonly string[];
  readonly sessionLabels?: readonly string[];
  readonly taints?: readonly string[];
  readonly approval?: string | null;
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
    session: context.session,
    labels: outcome.labels ?? [],
    sessionLabels: outcome.sessionLabels ?? [],
    taints: outcome.taints ?? [],
    approval: outcome.approval ?? null,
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
    session: null,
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

  const session = request.headers.get("portcullis-session");
  if (session !== null && !SESSION_ID.test(session)) {
    return reject(context, principal, null, {
      status: 400,
      code: ErrorCode.InvalidRequest,
      message: "Portcullis-Session must be 1 to 128 letters, digits, '.', '_', ':' or '-'",
      id: null,
    });
  }
  context.session = session;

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
  let policy: Pass["policy"] = null;
  if (call !== null) {
    const key = sessionKey(principal, session);
    const outcome = await decide(gate, principal, upstreamName, call, { key, id: session });
    if (!outcome.pass) {
      audit(context, {
        principal,
        message,
        tool,
        decision: outcome.decision,
        reason: outcome.reason,
        policyVersion: outcome.policyVersion,
        rule: outcome.rule,
        labels: outcome.labels,
        sessionLabels: outcome.sessionLabels,
        approval: outcome.approval,
        status: refusalStatus(call.method, outcome),
      });
      return refusal(context, message, call.method, outcome);
    }
    policy = {
      policyVersion: outcome.policyVersion,
      rule: outcome.rule,
      labels: outcome.labels,
      sessionLabels: outcome.sessionLabels,
      taints: outcome.taints,
      sessionKey: key,
      approval: outcome.approval,
    };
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
  if (outcome.decision === "rate_limited") {
    return 429;
  }
  return outcome.decision === "reject" ? 400 : 403;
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
  const code =
    outcome.decision === "rate_limited"
      ? ErrorCode.RateLimited
      : outcome.decision === "held"
        ? ErrorCode.ApprovalRequired
        : ErrorCode.PolicyDenied;
  const data = {
    ...(outcome.rule === null ? {} : { rule: outcome.rule }),
    ...(outcome.approval === null ? {} : { approval: outcome.approval }),
  };
  const error =
    Object.keys(data).length === 0
      ? { code, message: outcome.message }
      : { code, message: outcome.message, data };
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
  /** How a named call was let through, and what its answer adds to the session. */
  readonly policy?: {
    readonly policyVersion: number;
    readonly rule: string | null;
    readonly labels: readonly string[];
    readonly sessionLabels: readonly string[];
    readonly taints: readonly string[];
    readonly sessionKey: string;
    readonly approval: string | null;
  } | null;
}

async function forwardAndAudit(context: Context, pass: Pass): Promise<Response> {
  const { upstream, request, principal, message, tool, httpKind, body } = pass;
  const decided =
    pass.policy === undefined || pass.policy === null
      ? {}
      : {
          policyVersion: pass.policy.policyVersion,
          rule: pass.policy.rule,
          labels: pass.policy.labels,
          sessionLabels: pass.policy.sessionLabels,
          approval: pass.policy.approval,
        };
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
  // Taint before deliver: the answer's taints are stored before any of it reaches the agent, so
  // every call the answer could inspire is decided with them in force.
  const taints = pass.policy?.taints ?? [];
  if (pass.policy && taints.length > 0) {
    try {
      await context.gate.sessions.taint(pass.policy.sessionKey, taints, context.gate.sessionIdleMs);
    } catch (error) {
      await response.body?.cancel();
      log("error", "session labels not stored; answer withheld", {
        requestId: context.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      audit(context, {
        principal,
        message,
        tool,
        decision: "allow",
        reason: "taint-failed",
        ...decided,
        status: 502,
      });
      return jsonRpcError(
        {
          status: 502,
          code: ErrorCode.InternalError,
          message: "The answer was withheld: its labels could not be recorded",
          id: message?.kind === "request" ? message.id : null,
        },
        context.requestId,
      );
    }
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
    taints,
    status: response.status,
    ...(httpKind === undefined ? {} : { httpKind }),
  });
  return response;
}

/**
 * Read a `tools/list` answer, record its tools in the catalog, and hand the agent the answer with
 * only the tools it may see: those whose listed definition is the pinned one, and not
 * quarantined. A changed description never reaches the model.
 *
 * A JSON answer is read whole. An event stream is read until the answer arrives (a 2025-era
 * server may keep it open), and handed on as the events before it plus the rewritten answer.
 * Either way the size limit applies. If the catalog cannot be updated, the agent gets an error
 * rather than an unchecked list.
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
  const before: SseEvent[] = [];
  let text = "";
  let size = 0;
  let answer: {
    message: Record<string, unknown>;
    tools: readonly ListedTool[];
    event: SseEvent | null;
  } | null = null;
  const toolList = (data: string, event: SseEvent | null) => {
    const message = parseJson(data);
    const tools = readToolList(message, id);
    return tools === null ? null : { message: message as Record<string, unknown>, tools, event };
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      log("warn", "tool list too large to inspect", { requestId: context.requestId, limit });
      return toolListError(context, id, "The tool list is too large to inspect");
    }
    const chunk = decoder.decode(value, { stream: true });
    text += chunk;
    if (isStream) {
      for (const event of sse.push(chunk)) {
        if (answer === null) {
          answer = toolList(event.data, event);
          if (answer === null) {
            before.push(event);
          }
        }
      }
      if (answer !== null) {
        await reader.cancel();
        break;
      }
    }
  }
  if (!isStream) {
    text += decoder.decode();
    answer = toolList(text, null);
  }
  if (answer === null) {
    return new Response(text, { status: response.status, headers: response.headers });
  }
  let shown: readonly ListedTool[];
  try {
    const observed = await context.gate.catalog.observe(context.upstreamName, answer.tools);
    shown = observed.shown;
    if (observed.quarantined.length > 0) {
      log("warn", "quarantined tools withheld from a tool list", {
        requestId: context.requestId,
        upstream: context.upstreamName,
        tools: observed.quarantined.join(","),
      });
    }
  } catch (error) {
    log("error", "tool catalog not updated", {
      requestId: context.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return toolListError(context, id, "The tool list could not be checked");
  }
  const rewritten = JSON.stringify(
    withTools(
      answer.message,
      shown.map((tool) => tool.definition),
    ),
  );
  const body =
    answer.event === null
      ? rewritten
      : [...before, { data: rewritten, id: answer.event.id }].map(encodeEvent).join("");
  return new Response(body, { status: response.status, headers: response.headers });
}

function toolListError(context: Context, id: JsonRpcId, message: string): Response {
  return jsonRpcError(
    { status: 502, code: ErrorCode.InternalError, message, id },
    context.requestId,
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
