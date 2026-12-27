/**
 * Rate-limit buckets in Durable Objects: one object per bucket key, so every isolate in every
 * location counts against the same tokens. An object handles one request at a time, and its
 * storage calls are atomic between awaits, so take-and-store cannot interleave.
 */
import { DurableObject } from "cloudflare:workers";

import { takeToken, type Bucket } from "../../policy/bucket.ts";
import type { Limit } from "../../policy/document.ts";
import type { RateDecision, RateLimiter } from "../rate-limit.ts";

export class RateLimiterObject extends DurableObject {
  async take(limit: Limit): Promise<RateDecision> {
    const previous = (await this.ctx.storage.get<Bucket>("bucket")) ?? null;
    const taken = takeToken(previous, limit, Date.now());
    await this.ctx.storage.put("bucket", taken.bucket);
    return { allowed: taken.allowed, retryAfterMs: taken.retryAfterMs };
  }
}

export function durableRateLimiter(
  namespace: DurableObjectNamespace<RateLimiterObject>,
): RateLimiter {
  return (bucket, limit) => namespace.get(namespace.idFromName(bucket)).take(limit);
}
