import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  expiresAt,
  SEEN_GRAIN_MS,
  taint,
  use,
  type SessionState,
} from "../../src/policy/session.ts";

const IDLE = 3_600_000;

describe("session labels", () => {
  it("start empty, grow with taints, and keep each label once, sorted", () => {
    const first = use(null, 0, IDLE);
    expect(first).toEqual({ labels: [], store: { labels: [], seenAt: 0 } });
    const a = taint(first.store, ["untrusted_content"], 1000, IDLE);
    expect(a.labels).toEqual(["untrusted_content"]);
    const b = taint(a.store, ["sensitive_read", "untrusted_content"], 2000, IDLE);
    expect(b).toEqual({
      labels: ["sensitive_read", "untrusted_content"],
      store: { labels: ["sensitive_read", "untrusted_content"], seenAt: 0 },
    });
    expect(taint(b.store, ["sensitive_read"], 3000, IDLE).store).toBeNull();
  });

  it("store the time of last use only when it has moved by a grain", () => {
    const state: SessionState = { labels: ["x"], seenAt: 0 };
    expect(use(state, SEEN_GRAIN_MS - 1, IDLE).store).toBeNull();
    expect(use(state, SEEN_GRAIN_MS, IDLE).store).toEqual({ labels: ["x"], seenAt: SEEN_GRAIN_MS });
    expect(use(state, -5, IDLE).store).toBeNull();
  });

  it("end together after the idle window and a grain, not before", () => {
    const state: SessionState = { labels: ["x"], seenAt: 0 };
    expect(use(state, IDLE + SEEN_GRAIN_MS, IDLE).labels).toEqual(["x"]);
    expect(use(state, IDLE + SEEN_GRAIN_MS + 1, IDLE)).toEqual({
      labels: [],
      store: { labels: [], seenAt: IDLE + SEEN_GRAIN_MS + 1 },
    });
    expect(expiresAt(state, IDLE)).toBe(IDLE + SEEN_GRAIN_MS + 1);
  });

  it("never drop a label while calls keep coming within the idle window", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            gap: fc.integer({ min: 0, max: IDLE }),
            taints: fc.subarray(["a", "b", "c", "d"]),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        (steps) => {
          let stored: SessionState | null = null;
          let now = 0;
          const expected = new Set<string>();
          for (const step of steps) {
            now += step.gap;
            // Every call reads the labels first, as the gate does; some answers then taint.
            const read = use(stored, now, IDLE);
            expect(read.labels).toEqual([...expected].sort());
            stored = read.store ?? stored;
            if (step.taints.length > 0) {
              const grown = taint(stored, step.taints, now, IDLE);
              stored = grown.store ?? stored;
              step.taints.forEach((label) => expected.add(label));
            }
          }
        },
      ),
    );
  });
});
