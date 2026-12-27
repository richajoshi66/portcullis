/**
 * Polls the gateway for calls: the newest page first, then every few seconds whatever arrived
 * after the newest call shown. Polling stops while paused and skips while the tab is hidden.
 *
 * The calls reach D1 through the audit queue, so a call shows up a few seconds after it
 * happened: the queue batches for up to two seconds, then the poll interval adds up to two more.
 *
 * Changing filters is a new feed: the parent remounts this hook's component with a new `key`.
 */
import { useEffect, useReducer, useRef } from "react";

import { ApiError, fetchCalls } from "../api/client.ts";
import type { Call, CallFilters } from "../api/types.ts";
import { mergeCalls, newestSeq } from "./merge.ts";

export type FeedStatus = "loading" | "live" | "paused" | "error";

interface State {
  readonly calls: readonly Call[];
  readonly status: Exclude<FeedStatus, "paused">;
  readonly error: string | null;
  readonly updatedAt: number | null;
  /** How many calls the last poll added, for the screen-reader announcement. */
  readonly arrived: number;
}

type Action =
  | {
      readonly type: "loaded";
      readonly calls: readonly Call[];
      readonly at: number;
      readonly initial: boolean;
    }
  | { readonly type: "failed"; readonly message: string };

const INITIAL: State = { calls: [], status: "loading", error: null, updatedAt: null, arrived: 0 };

export function feedReducer(state: State, action: Action): State {
  if (action.type === "failed") {
    return { ...state, status: "error", error: action.message, arrived: 0 };
  }
  const known = new Set(state.calls.map((call) => call.seq));
  const added = action.calls.filter((call) => !known.has(call.seq)).length;
  return {
    calls: mergeCalls(state.calls, action.calls),
    status: "live",
    error: null,
    updatedAt: action.at,
    arrived: action.initial ? 0 : added,
  };
}

export type Fetcher = typeof fetchCalls;

export interface LiveOptions {
  readonly token: string;
  readonly filters: CallFilters;
  readonly paused: boolean;
  readonly onUnauthorized: (message: string) => void;
  readonly intervalMs?: number;
  readonly fetcher?: Fetcher;
  readonly now?: () => number;
}

export function useLiveCalls({
  token,
  filters,
  paused,
  onUnauthorized,
  intervalMs = 2000,
  fetcher = fetchCalls,
  now = Date.now,
}: LiveOptions) {
  const [state, dispatch] = useReducer(feedReducer, INITIAL);
  // The newest sequence number seen; kept across pauses so resuming fetches only what is new.
  const after = useRef<number | null>(null);

  useEffect(() => {
    if (paused) {
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!controller.signal.aborted) {
        timer = setTimeout(() => void tick(), intervalMs);
      }
    };
    const tick = async () => {
      if (document.visibilityState === "hidden") {
        schedule();
        return;
      }
      const since = after.current;
      try {
        const calls = await fetcher(token, filters, since, controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        const seq = newestSeq(calls);
        if (seq !== null && (after.current === null || seq > after.current)) {
          after.current = seq;
        } else if (after.current === null) {
          after.current = 0;
        }
        dispatch({ type: "loaded", calls, at: now(), initial: since === null });
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof ApiError && error.unauthorized) {
          onUnauthorized(error.message);
          return;
        }
        dispatch({
          type: "failed",
          message: error instanceof ApiError ? error.message : "Something went wrong.",
        });
      }
      schedule();
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [token, filters, paused, intervalMs, fetcher, now, onUnauthorized]);

  return { ...state, status: paused ? ("paused" as const) : state.status };
}
