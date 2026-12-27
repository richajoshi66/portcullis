import type { Limit } from "../policy/document.ts";

export interface RateDecision {
  readonly allowed: boolean;
  readonly retryAfterMs: number;
}

/** Take one token from the named bucket. Buckets are counted consistently across isolates. */
export type RateLimiter = (bucket: string, limit: Limit) => Promise<RateDecision>;
