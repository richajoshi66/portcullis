/**
 * The only place the dashboard talks to the gateway (lint rule `fetch-only-in-client`). Every
 * response is checked before the rest of the app sees it, and failures become one error type.
 */
import {
  DECISIONS,
  type Approval,
  type Call,
  type CallFilters,
  type Tool,
  type ToolVersion,
} from "./types.ts";

export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    /** The HTTP status, or 0 when the gateway could not be reached or answered nonsense. */
    readonly status: number,
    message: string,
    /** The gateway's problem code, when it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
  }

  /** The token is missing, refused or lacks the admin role: sign in again. */
  get unauthorized(): boolean {
    return this.status === 401 || (this.status === 403 && this.code !== "own_call");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nullableString = (value: unknown) => value === null || typeof value === "string";
const strings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export function isCall(value: unknown): value is Call {
  return (
    isRecord(value) &&
    Number.isInteger(value["seq"]) &&
    typeof value["id"] === "string" &&
    typeof value["at"] === "string" &&
    typeof value["principal"] === "string" &&
    typeof value["upstream"] === "string" &&
    nullableString(value["method"]) &&
    nullableString(value["tool"]) &&
    DECISIONS.includes(value["decision"] as Call["decision"]) &&
    nullableString(value["reason"]) &&
    nullableString(value["rule"]) &&
    (value["policyVersion"] === null || Number.isInteger(value["policyVersion"])) &&
    Number.isInteger(value["status"]) &&
    typeof value["latencyMs"] === "number"
  );
}

export function isApproval(value: unknown): value is Approval {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["status"] === "string" &&
    typeof value["principal"] === "string" &&
    nullableString(value["session"]) &&
    typeof value["upstream"] === "string" &&
    typeof value["method"] === "string" &&
    typeof value["target"] === "string" &&
    strings(value["argKeys"]) &&
    (value["arguments"] === null || isRecord(value["arguments"])) &&
    typeof value["rule"] === "string" &&
    nullableString(value["reason"]) &&
    strings(value["labels"]) &&
    strings(value["sessionLabels"]) &&
    typeof value["createdAt"] === "string" &&
    typeof value["expiresAt"] === "string"
  );
}

export function isTool(value: unknown): value is Tool {
  return (
    isRecord(value) &&
    typeof value["upstream"] === "string" &&
    typeof value["name"] === "string" &&
    (value["status"] === "active" || value["status"] === "quarantined") &&
    typeof value["hash"] === "string" &&
    isRecord(value["definition"]) &&
    typeof value["firstSeen"] === "string" &&
    typeof value["lastSeen"] === "string" &&
    nullableString(value["changedAt"])
  );
}

function isToolVersion(value: unknown): value is ToolVersion {
  return (
    isRecord(value) &&
    typeof value["hash"] === "string" &&
    isRecord(value["definition"]) &&
    typeof value["firstSeen"] === "string"
  );
}

interface Send {
  readonly method?: "GET" | "POST";
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** What a 404 or 409 means for this request. */
  readonly notFound?: string;
  readonly conflict?: string;
}

/** One request to the admin API: its JSON body, or an `ApiError` saying what went wrong. */
async function send(token: string, path: string, options: Send = {}): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiError(0, "The gateway could not be reached.");
  }
  const body: unknown = await response.json().catch(() => null);
  const problem = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  const code = typeof problem["code"] === "string" ? problem["code"] : null;
  if (response.status === 401) {
    throw new ApiError(401, "The token was refused. Sign in again.", code);
  }
  if (response.status === 403) {
    throw code === "own_call"
      ? new ApiError(403, "You cannot decide on your own call.", code)
      : new ApiError(403, "This token does not have the admin role.", code);
  }
  if (response.status === 404 && options.notFound !== undefined) {
    throw new ApiError(404, options.notFound, code);
  }
  if (response.status === 409 && options.conflict !== undefined) {
    throw new ApiError(409, options.conflict, code);
  }
  if (!response.ok) {
    throw new ApiError(response.status, `The gateway answered ${String(response.status)}.`, code);
  }
  return body;
}

function field<T>(
  body: unknown,
  name: string,
  check: (value: unknown) => value is T,
  what: string,
): T {
  const value = isRecord(body) ? body[name] : undefined;
  if (!check(value)) {
    throw new ApiError(0, `The gateway's answer was not ${what}.`);
  }
  return value;
}

const listOf =
  <T>(check: (value: unknown) => value is T) =>
  (value: unknown): value is T[] =>
    Array.isArray(value) && value.every(check);

export const PAGE = 100;

export function callsUrl(filters: CallFilters, after: number | null): string {
  const params = new URLSearchParams({ limit: String(after === null ? PAGE : 500) });
  if (after !== null) {
    params.set("after", String(after));
  }
  if (filters.decision !== null) {
    params.set("decision", filters.decision);
  }
  if (filters.tool.trim() !== "") {
    params.set("tool", filters.tool.trim());
  }
  if (filters.principal.trim() !== "") {
    params.set("principal", filters.principal.trim());
  }
  return `/api/calls?${params.toString()}`;
}

/**
 * Without `after`, the newest page of calls, newest first. With it, every call after that
 * sequence number, oldest first, so a poll never skips one.
 */
export async function fetchCalls(
  token: string,
  filters: CallFilters,
  after: number | null,
  signal?: AbortSignal,
): Promise<readonly Call[]> {
  const body = await send(token, callsUrl(filters, after), { signal });
  return field(body, "calls", listOf(isCall), "a list of calls");
}

/** Approval requests still waiting for a person, newest first. */
export async function fetchApprovals(
  token: string,
  signal?: AbortSignal,
): Promise<readonly Approval[]> {
  const body = await send(token, "/api/approvals?status=pending", { signal });
  return field(body, "approvals", listOf(isApproval), "a list of approval requests");
}

export async function decideApproval(
  token: string,
  id: string,
  decision: "approve" | "deny",
  note: string,
): Promise<Approval> {
  const body = await send(token, `/api/approvals/${encodeURIComponent(id)}`, {
    method: "POST",
    body: note.trim() === "" ? { decision } : { decision, note: note.trim() },
    notFound: "This request no longer exists.",
    conflict: "This request was already decided, or it lapsed.",
  });
  return field(body, "approval", isApproval, "an approval request");
}

/** Every tool the gateway has pinned, on every server. */
export async function fetchTools(token: string, signal?: AbortSignal): Promise<readonly Tool[]> {
  const body = await send(token, "/api/tools", { signal });
  return field(body, "tools", listOf(isTool), "a list of tools");
}

const toolPath = (upstream: string, name: string) =>
  `/api/tools/${encodeURIComponent(upstream)}/${encodeURIComponent(name)}`;

export interface ToolDetail {
  readonly tool: Tool;
  readonly versions: readonly ToolVersion[];
}

export async function fetchTool(
  token: string,
  upstream: string,
  name: string,
  signal?: AbortSignal,
): Promise<ToolDetail> {
  const body = await send(token, toolPath(upstream, name), {
    signal,
    notFound: "The gateway no longer knows this tool.",
  });
  return {
    tool: field(body, "tool", isTool, "a tool"),
    versions: field(body, "versions", listOf(isToolVersion), "a list of versions"),
  };
}

/** Pin a version of a tool, ending its quarantine. */
export async function approveTool(
  token: string,
  upstream: string,
  name: string,
  hash: string,
): Promise<Tool> {
  const body = await send(token, `${toolPath(upstream, name)}/approve`, {
    method: "POST",
    body: { hash },
    notFound: "The gateway no longer knows this version.",
  });
  return field(body, "tool", isTool, "a tool");
}

/** Everything the dashboard asks of the gateway; tests replace parts of it. */
export interface Api {
  readonly calls: typeof fetchCalls;
  readonly approvals: typeof fetchApprovals;
  readonly decide: typeof decideApproval;
  readonly tools: typeof fetchTools;
  readonly tool: typeof fetchTool;
  readonly approveTool: typeof approveTool;
}

export const GATEWAY: Api = {
  calls: fetchCalls,
  approvals: fetchApprovals,
  decide: decideApproval,
  tools: fetchTools,
  tool: fetchTool,
  approveTool,
};
