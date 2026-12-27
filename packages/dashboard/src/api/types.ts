/** What the gateway's `/api/calls` returns, as the dashboard uses it. */
export type Decision = "allow" | "deny" | "rate_limited" | "reject" | "held";

export const DECISIONS: readonly Decision[] = ["allow", "deny", "rate_limited", "reject", "held"];

export interface Call {
  readonly seq: number;
  readonly id: string;
  readonly at: string;
  readonly principal: string;
  readonly upstream: string;
  readonly method: string | null;
  readonly tool: string | null;
  readonly decision: Decision;
  readonly reason: string | null;
  readonly rule: string | null;
  readonly policyVersion: number | null;
  readonly status: number;
  readonly latencyMs: number;
}

export interface CallFilters {
  readonly decision: Decision | null;
  readonly tool: string;
  readonly principal: string;
}

export const NO_FILTERS: CallFilters = { decision: null, tool: "", principal: "" };
