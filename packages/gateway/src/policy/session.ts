/**
 * A session's labels over time. Labels only grow while the session is in use, and all of them
 * end together once it has been idle for longer than the idle window.
 *
 * To spare a storage write on every call, the time of last use is stored at a coarse grain:
 * only when it has moved by `SEEN_GRAIN_MS` or more. The stored time can therefore lag the true
 * last use by less than the grain, and expiry allows for it, so labels are never dropped early:
 * they last at least the idle window after the last call, and at most one grain more.
 */
export const SEEN_GRAIN_MS = 60_000;

export interface SessionState {
  readonly labels: readonly string[];
  /** Last use, possibly up to `SEEN_GRAIN_MS` behind the true last use. */
  readonly seenAt: number;
}

export interface Step {
  /** The labels in force for this call. */
  readonly labels: readonly string[];
  /** The state to store, or `null` when what is stored is still right. */
  readonly store: SessionState | null;
}

function expired(state: SessionState, now: number, idleMs: number): boolean {
  return now - state.seenAt > idleMs + SEEN_GRAIN_MS;
}

/** When a stored state can be deleted: the first moment it counts as expired. */
export function expiresAt(state: SessionState, idleMs: number): number {
  return state.seenAt + idleMs + SEEN_GRAIN_MS + 1;
}

/** A call arrives: the labels in force, and whether last use must be stored again. */
export function use(previous: SessionState | null, now: number, idleMs: number): Step {
  if (previous === null || expired(previous, now, idleMs)) {
    return { labels: [], store: { labels: [], seenAt: now } };
  }
  if (now - previous.seenAt >= SEEN_GRAIN_MS) {
    return { labels: previous.labels, store: { ...previous, seenAt: now } };
  }
  // A clock that stepped backwards leaves the stored time alone.
  return { labels: previous.labels, store: null };
}

/** An answer arrives carrying `taints`: the session's labels grow by them. */
export function taint(
  previous: SessionState | null,
  taints: readonly string[],
  now: number,
  idleMs: number,
): Step {
  const base = use(previous, now, idleMs);
  const labels = [...new Set([...base.labels, ...taints])].sort();
  const grown = labels.length !== base.labels.length;
  if (!grown) {
    return base;
  }
  // `base.store` is null only for a live, recently stored session, so `previous` is set.
  const seenAt = base.store === null ? (previous as SessionState).seenAt : base.store.seenAt;
  return { labels, store: { labels, seenAt } };
}
