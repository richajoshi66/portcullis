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

/** An approval request from `/api/approvals`, as the inbox shows it. */
export type ApprovalStatus = "pending" | "approved" | "denied" | "used" | "expired";

export interface Approval {
  readonly id: string;
  readonly status: ApprovalStatus;
  readonly principal: string;
  readonly session: string | null;
  readonly upstream: string;
  readonly method: string;
  readonly target: string;
  readonly argKeys: readonly string[];
  /** `null` once decided or lapsed, or when too large to keep. */
  readonly arguments: Readonly<Record<string, unknown>> | null;
  readonly rule: string;
  readonly reason: string | null;
  readonly labels: readonly string[];
  readonly sessionLabels: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** A tool from `/api/tools`: its pinned definition and whether it is quarantined. */
export interface Tool {
  readonly upstream: string;
  readonly name: string;
  readonly status: "active" | "quarantined";
  readonly hash: string;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly changedAt: string | null;
}

export interface ToolVersion {
  readonly hash: string;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly firstSeen: string;
}
