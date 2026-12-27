/** Keeping the feed's rows: newest first, each call once, at most `MAX_ROWS`. */
import type { Call } from "../api/types.ts";

export const MAX_ROWS = 500;

export function mergeCalls(current: readonly Call[], incoming: readonly Call[]): readonly Call[] {
  if (incoming.length === 0) {
    return current;
  }
  const bySeq = new Map<number, Call>();
  for (const call of [...current, ...incoming]) {
    bySeq.set(call.seq, call);
  }
  return [...bySeq.values()].sort((a, b) => b.seq - a.seq).slice(0, MAX_ROWS);
}

/** The highest sequence number shown, which the next poll asks for calls after. */
export function newestSeq(calls: readonly Call[]): number | null {
  return calls.reduce<number | null>(
    (max, call) => (max === null || call.seq > max ? call.seq : max),
    null,
  );
}
