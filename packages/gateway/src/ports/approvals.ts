/**
 * Approval requests for calls a `require_approval` rule held.
 *
 * A request is bound to one call by its fingerprint: the session, upstream, method, target and
 * arguments. Approving it grants that exact call once, within the rule's timeout of the
 * decision; denying it refuses that call for as long. Times are ISO 8601 strings in UTC, which
 * compare in time order.
 */
export type ApprovalStatus = "pending" | "approved" | "denied" | "used" | "expired";

export interface ApprovalRecord {
  readonly id: string;
  readonly fingerprint: string;
  readonly status: ApprovalStatus;
  /** Who made the call, and the `Portcullis-Session` value it carried. */
  readonly principal: string;
  readonly session: string | null;
  readonly upstream: string;
  readonly method: string;
  readonly target: string;
  readonly argKeys: readonly string[];
  /** The arguments, for the person deciding; `null` once decided or expired, or if too large. */
  readonly arguments: Readonly<Record<string, unknown>> | null;
  readonly rule: string;
  /** The rule's message, for the person deciding. */
  readonly reason: string | null;
  readonly policyVersion: number;
  readonly labels: readonly string[];
  readonly sessionLabels: readonly string[];
  readonly timeoutMs: number;
  readonly createdAt: string;
  /** While pending, when the request lapses; once decided, when the decision stops standing. */
  readonly expiresAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly note: string | null;
  readonly usedAt: string | null;
}

export type NewApproval = Omit<
  ApprovalRecord,
  "status" | "expiresAt" | "decidedBy" | "decidedAt" | "note" | "usedAt"
>;

export type Decided =
  | { readonly ok: true; readonly record: ApprovalRecord }
  | { readonly ok: false; readonly why: "not-found" | "not-pending" };

export interface Approvals {
  /**
   * Use the approval granted for this call, if one stands: it becomes `used`, atomically, so a
   * grant admits one call. Returns the approval's id, or `null`.
   */
  consume(fingerprint: string, at: string): Promise<string | null>;
  /** A standing denial of this call, if there is one. */
  denied(fingerprint: string, at: string): Promise<ApprovalRecord | null>;
  /**
   * The pending request for this call: the one already waiting, or `request`, stored now. At
   * most one request per call is pending at a time; lapsed ones are marked expired first.
   */
  hold(request: NewApproval): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | null>;
  /** Newest first. Pending requests past their time are marked expired first. */
  list(
    status: ApprovalStatus | null,
    at: string,
    limit: number,
  ): Promise<readonly ApprovalRecord[]>;
  /**
   * Approve or deny a pending request that has not lapsed. Exactly one of any number of
   * concurrent decisions on one request succeeds. Clears the stored arguments.
   */
  decide(
    id: string,
    decision: "approved" | "denied",
    by: string,
    note: string | null,
    at: string,
  ): Promise<Decided>;
}
