/**
 * Load something from the gateway, then again every `intervalMs` (or only on `reload` when it
 * is `null`). A load in flight is aborted when the inputs change or the component goes away,
 * and polling skips while the tab is hidden. Auth failures go to `onUnauthorized`.
 */
import { useCallback, useEffect, useState } from "react";

import { ApiError } from "./client.ts";

export interface Polled<T> {
  readonly data: T | null;
  readonly error: string | null;
  readonly reload: () => void;
}

export function usePoll<T>(
  load: (signal: AbortSignal) => Promise<T>,
  intervalMs: number | null,
  onUnauthorized: (message: string) => void,
): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const reload = useCallback(() => {
    setRound((value) => value + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState !== "hidden") {
        try {
          const next = await load(controller.signal);
          if (controller.signal.aborted) {
            return;
          }
          setData(next);
          setError(null);
        } catch (failure) {
          if (controller.signal.aborted) {
            return;
          }
          if (failure instanceof ApiError && failure.unauthorized) {
            onUnauthorized(failure.message);
            return;
          }
          setError(failure instanceof ApiError ? failure.message : "Something went wrong.");
        }
      }
      if (intervalMs !== null && !controller.signal.aborted) {
        timer = setTimeout(() => void tick(), intervalMs);
      }
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load, intervalMs, onUnauthorized, round]);

  return { data, error, reload };
}
