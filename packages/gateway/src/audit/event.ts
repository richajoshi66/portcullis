/**
 * What the audit chain records: every authenticated request to the data plane, every change
 * of policy, and every approval of a tool definition. Argument values are never stored: only their keys and a digest, until the
 * detectors that can redact them exist.
 */
import type { Era } from "../protocol/mcp.ts";

/**
 * - `allow`: forwarded to the upstream.
 * - `deny`: the policy refused it.
 * - `rate_limited`: a `rate_limit` rule matched and its bucket was empty.
 * - `reject`: refused before policy ran: a protocol error, an unknown tool, invalid arguments.
 * - `held`: a `require_approval` rule matched and no approval stands yet; a person is asked.
 */
export type Decision = "allow" | "deny" | "rate_limited" | "reject" | "held";

export interface CallEvent {
  readonly v: 1;
  readonly type: "call";
  /** Unique per request; the chain refuses a second record with the same id. */
  readonly id: string;
  readonly at: string;
  readonly requestId: string;
  readonly principal: string;
  readonly upstream: string;
  readonly era: Era | null;
  readonly revision: string | null;
  readonly rpc: {
    readonly kind: string;
    readonly method: string | null;
    readonly id: string | null;
  };
  readonly tool: string | null;
  readonly argKeys: readonly string[];
  readonly argsDigest: string | null;
  readonly decision: Decision;
  /** Why: a protocol error code, an inspection result, or how the policy decided. */
  readonly reason: string | null;
  /** The policy version in force, when policy was consulted. */
  readonly policyVersion: number | null;
  /** The rule that decided, when one did. */
  readonly rule: string | null;
  /** The caller's `Portcullis-Session` value, if it sent one. */
  readonly session: string | null;
  /** The call's labels, from the policy's `classify` entries. */
  readonly labels: readonly string[];
  /** The session's labels when the call was decided. */
  readonly sessionLabels: readonly string[];
  /** Labels this call's answer added to the session. */
  readonly taints: readonly string[];
  /** The approval request that holds the call, refused it, or was used to let it through. */
  readonly approval: string | null;
  readonly status: number;
  readonly latencyMs: number;
}

export interface PolicyEvent {
  readonly v: 1;
  readonly type: "policy";
  readonly id: string;
  readonly at: string;
  readonly requestId: string;
  /** Who stored the new version. */
  readonly principal: string;
  readonly version: number;
  /** SHA-256 of the policy's source text. */
  readonly digest: string;
}

export interface ToolEvent {
  readonly v: 1;
  readonly type: "tool";
  readonly id: string;
  readonly at: string;
  readonly requestId: string;
  /** Who approved the definition. */
  readonly principal: string;
  readonly upstream: string;
  readonly tool: string;
  /** SHA-256 of the approved definition, now pinned. */
  readonly hash: string;
}

/** A person approved or denied a held call. */
export interface ApprovalEvent {
  readonly v: 1;
  readonly type: "approval";
  readonly id: string;
  readonly at: string;
  readonly requestId: string;
  /** Who decided. */
  readonly principal: string;
  readonly approval: string;
  readonly decision: "approved" | "denied";
  readonly note: string | null;
}

export type AuditEvent = CallEvent | PolicyEvent | ToolEvent | ApprovalEvent;
