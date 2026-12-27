/**
 * Token-bucket arithmetic for `rate_limit` rules. A bucket holds up to `requests` tokens and
 * refills continuously at `requests` per period; each call takes one. Bursts up to the limit
 * are allowed, and the long-run rate never exceeds it.
 *
 * Pure: the caller passes the time and stores the bucket (a Durable Object per bucket key).
 */
import type { Limit } from "./document.ts";

export interface Bucket {
  readonly tokens: number;
  /** Milliseconds since the epoch when `tokens` was computed. */
  readonly updatedAt: number;
}

export interface Taken {
  readonly bucket: Bucket;
  readonly allowed: boolean;
  /** When refused, how long until one token is available; 0 when allowed. */
  readonly retryAfterMs: number;
}

export function takeToken(previous: Bucket | null, limit: Limit, now: number): Taken {
  const rate = limit.requests / limit.periodMs;
  const start = previous ?? { tokens: limit.requests, updatedAt: now };
  // A clock that steps backwards refills nothing rather than draining the bucket.
  const elapsed = Math.max(0, now - start.updatedAt);
  const available = Math.min(limit.requests, start.tokens + elapsed * rate);
  const updatedAt = Math.max(now, start.updatedAt);
  if (available >= 1) {
    return { bucket: { tokens: available - 1, updatedAt }, allowed: true, retryAfterMs: 0 };
  }
  return {
    bucket: { tokens: available, updatedAt },
    allowed: false,
    // Not (1 - available) / rate: the reciprocal of a rate loses a hair of precision, and
    // ceil turns 3_600_000.0000000005 into a second too many.
    retryAfterMs: Math.ceil(((1 - available) * limit.periodMs) / limit.requests),
  };
}
