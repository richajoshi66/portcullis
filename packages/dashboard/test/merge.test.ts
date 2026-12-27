import { describe, expect, it } from "vitest";

import { MAX_ROWS, mergeCalls, newestSeq } from "../src/feed/merge.ts";
import { feedReducer } from "../src/feed/useLiveCalls.ts";
import { callName, clockTime, latency } from "../src/feed/format.ts";
import { call } from "./calls.ts";

describe("merging the feed", () => {
  it("keeps rows newest first, each once, whatever order they arrive in", () => {
    const merged = mergeCalls([call(3), call(1)], [call(2), call(4), call(3, { status: 502 })]);
    expect(merged.map((c) => [c.seq, c.status])).toEqual([
      [4, 200],
      [3, 502],
      [2, 200],
      [1, 200],
    ]);
  });

  it("returns the same rows when nothing arrived, and keeps at most MAX_ROWS", () => {
    const rows = [call(1)];
    expect(mergeCalls(rows, [])).toBe(rows);
    const many = Array.from({ length: MAX_ROWS + 20 }, (_, i) => call(i + 1));
    const kept = mergeCalls([], many);
    expect(kept).toHaveLength(MAX_ROWS);
    expect(kept[0]?.seq).toBe(MAX_ROWS + 20);
  });

  it("finds the newest sequence number", () => {
    expect(newestSeq([])).toBeNull();
    expect(newestSeq([call(2), call(9), call(4)])).toBe(9);
  });

  it("counts only calls it had not shown as arrivals, and none on the first page", () => {
    const first = feedReducer(
      { calls: [], status: "loading", error: null, updatedAt: null, arrived: 0 },
      { type: "loaded", calls: [call(1), call(2)], at: 5, initial: true },
    );
    expect(first).toMatchObject({ status: "live", arrived: 0, updatedAt: 5 });
    const next = feedReducer(first, {
      type: "loaded",
      calls: [call(2), call(3)],
      at: 6,
      initial: false,
    });
    expect(next.arrived).toBe(1);
    const failed = feedReducer(next, { type: "failed", message: "down" });
    expect(failed).toMatchObject({ status: "error", error: "down", arrived: 0 });
    expect(failed.calls).toHaveLength(3);
  });
});

describe("formatting", () => {
  it("shows UTC clock time, latency and what was called", () => {
    expect(clockTime("2027-01-04T09:05:07.123Z")).toBe("09:05:07");
    expect(clockTime("odd")).toBe("odd");
    expect(latency(12.4)).toBe("12 ms");
    expect(latency(2500)).toBe("2.5 s");
    expect(callName(call(1))).toBe("notes.search");
    expect(callName(call(1, { tool: null }))).toBe("tools/call");
    expect(callName(call(1, { tool: null, method: null }))).toBe("(no method)");
  });
});
