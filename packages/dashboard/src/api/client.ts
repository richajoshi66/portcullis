/**
 * The only place the dashboard talks to the gateway (lint rule `fetch-only-in-client`). Every
 * response is checked before the rest of the app sees it, and auth failures become one error.
 */
import { DECISIONS, type Call, type CallFilters } from "./types.ts";

export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    /** The HTTP status, or 0 when the gateway could not be reached or answered nonsense. */
    readonly status: number,
    message: string,
  ) {
    super(message);
  }

  get unauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nullableString = (value: unknown) => value === null || typeof value === "string";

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
  let response: Response;
  try {
    response = await fetch(callsUrl(filters, after), {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiError(0, "The gateway could not be reached.");
  }
  if (response.status === 401) {
    throw new ApiError(401, "The token was refused. Sign in again.");
  }
  if (response.status === 403) {
    throw new ApiError(403, "This token does not have the admin role.");
  }
  if (!response.ok) {
    throw new ApiError(response.status, `The gateway answered ${String(response.status)}.`);
  }
  const body: unknown = await response.json().catch(() => null);
  const calls = isRecord(body) ? body["calls"] : undefined;
  if (!Array.isArray(calls) || !calls.every(isCall)) {
    throw new ApiError(0, "The gateway's answer was not a list of calls.");
  }
  return calls;
}
