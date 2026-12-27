/**
 * MCP over Streamable HTTP, as far as a gateway needs it: read one POSTed JSON-RPC message,
 * decide which protocol revision it belongs to, and check the 2026-07-28 routing headers
 * against the body.
 *
 * Pure: no I/O, no clock. Every decision the gateway makes reads the parsed body, never the
 * headers alone; the headers are only checked for agreement (decision record 2).
 */

/** The revision whose routing headers (`Mcp-Method`, `Mcp-Name`) are checked. */
export const MODERN_REVISION = "2026-07-28";

/** Earlier revisions that already used Streamable HTTP. 2024-11-05 used a different transport. */
export const LEGACY_REVISIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];

/** What a 2025-era server assumes when a request names no revision (2025-06-18, Transports). */
const ASSUMED_LEGACY_REVISION = "2025-03-26";

/** Where a 2026-07-28 request claims its revision. */
export const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  HeaderMismatch: -32020,
  UnsupportedProtocolVersion: -32022,
  /** Server-defined (the JSON-RPC range -32000 to -32099): the gateway's policy refused. */
  PolicyDenied: -32050,
  RateLimited: -32051,
  /** A `require_approval` rule holds the call until a person approves it. */
  ApprovalRequired: -32052,
} as const;

/** Methods whose target must also travel in the `Mcp-Name` header, and the param that names it. */
const NAMED_METHODS: Readonly<Record<string, string>> = {
  "tools/call": "name",
  "resources/read": "uri",
  "prompts/get": "name",
};

export type JsonRpcId = string | number;
export type Era = "modern" | "legacy";
type Params = Readonly<Record<string, unknown>>;

export type McpMessage =
  | {
      readonly kind: "request";
      readonly id: JsonRpcId;
      readonly method: string;
      readonly params: Params | undefined;
      readonly era: Era;
      readonly revision: string;
    }
  | {
      readonly kind: "notification";
      readonly method: string;
      readonly params: Params | undefined;
      readonly era: Era;
      readonly revision: string;
    }
  | {
      /** A client answering a server-initiated request (2025-era sampling, elicitation, roots). */
      readonly kind: "response";
      readonly id: JsonRpcId;
      readonly era: "legacy";
      readonly revision: string;
    };

export interface ProtocolError {
  readonly status: number;
  readonly code: number;
  readonly message: string;
  /** The request id when it could be read, so the client can match the error to its request. */
  readonly id: JsonRpcId | null;
  readonly data?: Readonly<Record<string, unknown>>;
}

export type Parsed = { readonly ok: true; readonly message: McpMessage } | ProtocolFailure;
export interface ProtocolFailure {
  readonly ok: false;
  readonly error: ProtocolError;
}

/** Header lookup in the shape of `Headers.get`: case-insensitive, `null` when absent. */
export type HeaderLookup = (name: string) => string | null;

export interface ToolCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

function fail(
  status: number,
  code: number,
  message: string,
  id: JsonRpcId | null,
  data?: Readonly<Record<string, unknown>>,
): ProtocolFailure {
  return {
    ok: false,
    error: data === undefined ? { status, code, message, id } : { status, code, message, id, data },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

/**
 * Decode a header value that may use the 2026-07-28 sentinel for non-ASCII text,
 * `=?base64?<base64 of the UTF-8 bytes>?=`. Returns `null` for a malformed sentinel.
 */
export function decodeHeaderValue(value: string): string | null {
  const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (match === null) {
    return value;
  }
  try {
    const bytes = Uint8Array.from(atob(match[1] ?? ""), (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Parse one POSTed body and check it against its headers. */
export function parseMessage(body: string, header: HeaderLookup): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return fail(400, ErrorCode.ParseError, "Parse error: the body is not JSON", null);
  }
  if (Array.isArray(value)) {
    return fail(400, ErrorCode.InvalidRequest, "Batches are not supported", null);
  }
  if (!isRecord(value) || value["jsonrpc"] !== "2.0") {
    return fail(400, ErrorCode.InvalidRequest, "Invalid request: not a JSON-RPC 2.0 message", null);
  }

  const rawId = value["id"];
  const id = isId(rawId) ? rawId : null;
  const method = value["method"];

  if (method === undefined) {
    if (id !== null && ("result" in value || "error" in value)) {
      return legacyResponse(id, header);
    }
    return fail(400, ErrorCode.InvalidRequest, "Invalid request: no method", id);
  }
  if (typeof method !== "string" || method.length === 0) {
    return fail(400, ErrorCode.InvalidRequest, "Invalid request: the method must be a string", id);
  }
  if ("id" in value && id === null) {
    return fail(
      400,
      ErrorCode.InvalidRequest,
      "Invalid request: the id must be a string or an integer",
      null,
    );
  }
  const rawParams = value["params"];
  if (rawParams !== undefined && !isRecord(rawParams)) {
    return fail(400, ErrorCode.InvalidRequest, "Invalid request: params must be an object", id);
  }
  const params: Params | undefined = rawParams;

  const era = classify(method, params, id, header);
  if (!era.ok) {
    return era;
  }
  const { revision } = era;
  const message: McpMessage =
    id === null
      ? { kind: "notification", method, params, era: era.era, revision }
      : { kind: "request", id, method, params, era: era.era, revision };
  return { ok: true, message };
}

type Classified =
  { readonly ok: true; readonly era: Era; readonly revision: string } | ProtocolFailure;

function classify(
  method: string,
  params: Params | undefined,
  id: JsonRpcId | null,
  header: HeaderLookup,
): Classified {
  const meta = params?.["_meta"];
  const claim = isRecord(meta) ? meta[PROTOCOL_VERSION_META] : undefined;
  const versionHeader = header("mcp-protocol-version");

  if (claim !== undefined) {
    if (typeof claim !== "string") {
      return fail(
        400,
        ErrorCode.InvalidParams,
        "Invalid params: the protocol version claim must be a string",
        id,
      );
    }
    if (claim !== MODERN_REVISION) {
      return unsupported(claim, id);
    }
    const mismatch = checkRoutingHeaders(claim, method, params, id, header);
    return mismatch ?? { ok: true, era: "modern", revision: claim };
  }

  if (versionHeader === MODERN_REVISION) {
    return fail(
      400,
      ErrorCode.InvalidParams,
      `Invalid params: a ${MODERN_REVISION} request must carry its protocol version in params._meta`,
      id,
    );
  }
  const initializeVersion = method === "initialize" ? params?.["protocolVersion"] : undefined;
  if (method === "initialize") {
    // The handshake names the revision the client wants; the server may answer with another, so
    // any string is passed on and the upstream negotiates.
    return typeof initializeVersion === "string"
      ? { ok: true, era: "legacy", revision: initializeVersion }
      : fail(
          400,
          ErrorCode.InvalidParams,
          "Invalid params: initialize needs a protocolVersion",
          id,
        );
  }
  const revision = versionHeader ?? ASSUMED_LEGACY_REVISION;
  return LEGACY_REVISIONS.includes(revision)
    ? { ok: true, era: "legacy", revision }
    : unsupported(revision, id);
}

function legacyResponse(id: JsonRpcId, header: HeaderLookup): Parsed {
  const revision = header("mcp-protocol-version") ?? ASSUMED_LEGACY_REVISION;
  if (!LEGACY_REVISIONS.includes(revision)) {
    return fail(
      400,
      ErrorCode.InvalidRequest,
      "Invalid request: responses are posted only by 2025-era clients",
      id,
    );
  }
  return { ok: true, message: { kind: "response", id, era: "legacy", revision } };
}

function unsupported(revision: string, id: JsonRpcId | null): ProtocolFailure {
  return fail(
    400,
    ErrorCode.UnsupportedProtocolVersion,
    `Unsupported protocol version: ${revision}`,
    id,
    {
      supported: [MODERN_REVISION, ...LEGACY_REVISIONS],
      requested: revision,
    },
  );
}

/** 2026-07-28 Streamable HTTP: the headers must agree with the body, or the request is refused. */
function checkRoutingHeaders(
  revision: string,
  method: string,
  params: Params | undefined,
  id: JsonRpcId | null,
  header: HeaderLookup,
): ProtocolFailure | null {
  const mismatch = (what: string) =>
    fail(400, ErrorCode.HeaderMismatch, `Header mismatch: ${what} does not match the body`, id);

  if (header("mcp-protocol-version") !== revision) {
    return mismatch("MCP-Protocol-Version");
  }
  const methodHeader = header("mcp-method");
  if (methodHeader === null || decodeHeaderValue(methodHeader) !== method) {
    return mismatch("Mcp-Method");
  }
  const nameParam = NAMED_METHODS[method];
  if (nameParam !== undefined) {
    const target = params?.[nameParam];
    const nameHeader = header("mcp-name");
    if (
      typeof target !== "string" ||
      nameHeader === null ||
      decodeHeaderValue(nameHeader) !== target
    ) {
      return mismatch("Mcp-Name");
    }
  }
  return null;
}

/** The tool and arguments of a `tools/call` request, or an invalid-params error. */
export function readToolCall(
  message: McpMessage,
): { readonly ok: true; readonly call: ToolCall } | ProtocolFailure {
  const id = message.kind === "notification" ? null : message.id;
  if (message.kind !== "request" || message.method !== "tools/call") {
    return fail(400, ErrorCode.InvalidRequest, "Not a tools/call request", id);
  }
  const name = message.params?.["name"];
  const args = message.params?.["arguments"] ?? {};
  if (typeof name !== "string" || name.length === 0) {
    return fail(400, ErrorCode.InvalidParams, "Invalid params: tools/call needs a tool name", id);
  }
  if (!isRecord(args)) {
    return fail(
      400,
      ErrorCode.InvalidParams,
      "Invalid params: tool arguments must be an object",
      id,
    );
  }
  return { ok: true, call: { name, arguments: args } };
}

export interface NamedCall {
  readonly method: string;
  /** The tool name, the resource URI or the prompt name. */
  readonly target: string;
  /** Tool or prompt arguments; empty for resources. */
  readonly arguments: Readonly<Record<string, unknown>>;
}

/**
 * The target of a request that acts on a named capability (`tools/call`, `resources/read`,
 * `prompts/get`), or `null` for any other message. These are the requests policy decides.
 */
export function readNamedCall(
  message: McpMessage,
): { readonly ok: true; readonly call: NamedCall | null } | ProtocolFailure {
  if (message.kind !== "request") {
    return { ok: true, call: null };
  }
  const param = NAMED_METHODS[message.method];
  if (param === undefined) {
    return { ok: true, call: null };
  }
  const target = message.params?.[param];
  if (typeof target !== "string" || target.length === 0) {
    return fail(
      400,
      ErrorCode.InvalidParams,
      `Invalid params: ${message.method} needs a ${param}`,
      message.id,
    );
  }
  const args = message.method === "resources/read" ? {} : (message.params?.["arguments"] ?? {});
  if (!isRecord(args)) {
    return fail(
      400,
      ErrorCode.InvalidParams,
      "Invalid params: arguments must be an object",
      message.id,
    );
  }
  return { ok: true, call: { method: message.method, target, arguments: args } };
}
