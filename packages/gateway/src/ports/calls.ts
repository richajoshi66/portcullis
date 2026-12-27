/** The queryable log of calls behind the live feed: one row per call event in the chain. */
import type { Decision } from "../audit/event.ts";

export interface CallRow {
  /** The chain record's sequence number. */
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

export interface CallQuery {
  /** Rows after this sequence number, oldest first; `null` for the newest rows, newest first. */
  readonly after: number | null;
  readonly limit: number;
  readonly decision: Decision | null;
  readonly tool: string | null;
  readonly principal: string | null;
  readonly upstream: string | null;
}

export interface CallLog {
  calls(query: CallQuery): Promise<readonly CallRow[]>;
  call(id: string): Promise<CallRow | null>;
}
