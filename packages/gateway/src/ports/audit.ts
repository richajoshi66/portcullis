/** Storage the audit chain needs, whatever holds it. */
import type { Anchor, AuditRecord, ChainHead } from "../audit/chain.ts";
import type { AuditEvent } from "../audit/event.ts";
import type { CallRow } from "./calls.ts";

/** A record to append, with its call row when the event is a call. */
export interface Appended {
  readonly record: AuditRecord;
  readonly eventId: string;
  readonly call: CallRow | null;
}

export interface AuditStore {
  head(): Promise<ChainHead | null>;
  /** Which of these event ids are already in the chain. */
  existing(eventIds: readonly string[]): Promise<ReadonlySet<string>>;
  /**
   * Append records, and their call rows, atomically: all of them or none. Fails if any sequence
   * number or event id is taken.
   */
  append(records: readonly Appended[]): Promise<void>;
  /** Records with `seq > afterSeq`, in order. */
  page(afterSeq: number, limit: number): Promise<readonly AuditRecord[]>;
}

export interface AnchorStore {
  put(anchor: Anchor): Promise<void>;
  list(): Promise<readonly Anchor[]>;
}

/** Hands an event to the asynchronous writer. */
export type AuditSink = (event: AuditEvent) => Promise<void>;
