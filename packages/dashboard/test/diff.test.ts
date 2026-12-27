import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { definitionText, diffLines } from "../src/tools/diff.ts";

const join = (lines: readonly { text: string }[]) => lines.map((line) => line.text).join("\n");

describe("the tool diff", () => {
  it("marks what was removed and what was added", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
    expect(diffLines("same", "same")).toEqual([{ kind: "same", text: "same" }]);
  });

  it("gives back each side: drop the added lines for before, the removed ones for after", async () => {
    const text = fc
      .array(fc.constantFrom("a", "b", "c", "d", ""), { maxLength: 30 })
      .map((lines) => lines.join("\n"));
    await fc.assert(
      fc.property(text, text, (before, after) => {
        const lines = diffLines(before, after);
        expect(join(lines.filter((line) => line.kind !== "added"))).toBe(before);
        expect(join(lines.filter((line) => line.kind !== "removed"))).toBe(after);
      }),
    );
  });

  it("keeps as many lines as possible unchanged", () => {
    const lines = diffLines("x\na\nb\nc", "a\nb\nc\ny");
    expect(lines.filter((line) => line.kind === "same")).toHaveLength(3);
  });

  it("shows a full rewrite past the size bound", () => {
    const big = Array.from({ length: 1001 }, (_, i) => String(i)).join("\n");
    const lines = diffLines(big, `${big}\nmore`);
    expect(lines.filter((line) => line.kind === "same")).toHaveLength(0);
    expect(lines).toHaveLength(1001 + 1002);
  });

  it("compares definitions with keys sorted, as the pinning hash does", () => {
    const one = definitionText({ name: "t", inputSchema: { b: 1, a: [{ y: 1, x: 2 }] } });
    const two = definitionText({ inputSchema: { a: [{ x: 2, y: 1 }], b: 1 }, name: "t" });
    expect(one).toBe(two);
    expect(one.indexOf('"inputSchema"')).toBeLessThan(one.indexOf('"name"'));
  });
});
