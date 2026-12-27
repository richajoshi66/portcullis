import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { takeToken, type Bucket } from "../../src/policy/bucket.ts";

const LIMIT = { requests: 3, periodMs: 60_000 };

describe("the token bucket", () => {
  it("allows a burst up to the limit, then refuses with the wait for one token", () => {
    let bucket: Bucket | null = null;
    const results = [];
    for (let i = 0; i < 4; i++) {
      const taken = takeToken(bucket, LIMIT, 1_000);
      bucket = taken.bucket;
      results.push(taken.allowed);
    }
    expect(results).toEqual([true, true, true, false]);
    expect(takeToken(bucket, LIMIT, 1_000).retryAfterMs).toBe(20_000);
  });

  it("refills continuously, never above the limit", () => {
    const empty = { tokens: 0, updatedAt: 0 };
    expect(takeToken(empty, LIMIT, 19_999).allowed).toBe(false);
    expect(takeToken(empty, LIMIT, 20_000).allowed).toBe(true);
    expect(takeToken(empty, LIMIT, 10 * 60_000).bucket.tokens).toBe(2);
  });

  it("refills nothing when the clock steps backwards", () => {
    const taken = takeToken({ tokens: 0.5, updatedAt: 50_000 }, LIMIT, 10_000);
    expect(taken).toEqual({
      bucket: { tokens: 0.5, updatedAt: 50_000 },
      allowed: false,
      retryAfterMs: 10_000,
    });
  });

  it("never admits more than the limit plus what the elapsed time refills", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1_000, max: 3_600_000 }),
        fc.array(fc.integer({ min: 0, max: 7_200_000 }), { minLength: 1, maxLength: 200 }),
        (requests, periodMs, times) => {
          const sorted = [...times].sort((a, b) => a - b);
          const limit = { requests, periodMs };
          let bucket: Bucket | null = null;
          let admitted = 0;
          for (const now of sorted) {
            const taken = takeToken(bucket, limit, now);
            bucket = taken.bucket;
            admitted += taken.allowed ? 1 : 0;
          }
          const span = (sorted.at(-1) ?? 0) - (sorted[0] ?? 0);
          expect(admitted).toBeLessThanOrEqual(requests + Math.floor((span * requests) / periodMs));
        },
      ),
      { numRuns: 300 },
    );
  });
});
