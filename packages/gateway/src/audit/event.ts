/**
 * What the audit chain records about one tool-protocol request. Argument values are never
 * stored: only their keys and a digest, until the detectors that can redact them exist.
 */
import type { Era } from "../protocol/mcp.ts";

export type Decision = "allow" | "reject";

export interface AuditEvent {
  readonly v: 1;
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
  /** Why a request was rejected: a protocol error code or a short reason. */
  readonly reason: string | null;
  readonly status: number;
  readonly latencyMs: number;
}
