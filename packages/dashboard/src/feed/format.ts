import type { Call, Decision } from "../api/types.ts";

export const DECISION_LABELS: Readonly<Record<Decision, string>> = {
  allow: "Allowed",
  deny: "Denied",
  rate_limited: "Rate limited",
  reject: "Rejected",
  held: "Held for approval",
};

/** `HH:MM:SS` in UTC: the same on every machine, and the audit trail's timezone. */
export function clockTime(iso: string): string {
  return iso.length >= 19 ? iso.slice(11, 19) : iso;
}

export function latency(ms: number): string {
  return ms < 1000 ? `${String(Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** What was called: the tool, else the JSON-RPC method, else the HTTP kind. */
export function callName(call: Call): string {
  return call.tool ?? call.method ?? "(no method)";
}
