/** Storage the audit chain needs, whatever holds it. */
import type { Anchor, AuditRecord, ChainHead } from "../audit/chain.ts";
import type { AuditEvent } from "../audit/event.ts";

export interface AuditStore {
  head(): Promise<ChainHead | null>;
  /** Which of these event ids are already in the chain. */
  existing(eventIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** Append records atomically: all of them or none. Fails if any sequence number is taken. */
  append(
    records: readonly { readonly record: AuditRecord; readonly eventId: string }[],
  ): Promise<void>;
  /** Records with `seq > afterSeq`, in order. */
  page(afterSeq: number, limit: number): Promise<readonly AuditRecord[]>;
}

export interface AnchorStore {
  put(anchor: Anchor): Promise<void>;
  list(): Promise<readonly Anchor[]>;
}

/** Hands an event to the asynchronous writer. */
export type AuditSink = (event: AuditEvent) => Promise<void>;
