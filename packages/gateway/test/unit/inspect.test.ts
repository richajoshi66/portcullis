import { describe, expect, it } from "vitest";

import { TtlCache } from "../../src/core/ttl-cache.ts";
import { checkArguments, draftOf } from "../../src/inspect/schema.ts";

const SEARCH = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", maximum: 50 } },
  required: ["query"],
  additionalProperties: false,
};

describe("checking arguments against a tool's schema", () => {
  it("accepts arguments that match", () => {
    expect(checkArguments("search", SEARCH, { query: "plans", limit: 5 })).toEqual({ ok: true });
  });

  it("names where and why arguments fail, without the wrapping noise", () => {
    const check = checkArguments("search", SEARCH, { limit: 500, extra: true });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      const text = check.problems.join(" | ");
      expect(text).toContain("query");
      expect(text).toContain("/limit");
      expect(check.problems.length).toBeLessThanOrEqual(5);
    }
  });

  it("reads the dialect a schema declares", () => {
    expect(draftOf({})).toBe("2020-12");
    expect(draftOf({ $schema: "http://json-schema.org/draft-07/schema#" })).toBe("7");
    expect(draftOf({ $schema: "http://json-schema.org/draft-06/schema#" })).toBe("7");
    expect(draftOf({ $schema: "http://json-schema.org/draft-04/schema#" })).toBe("4");
    expect(draftOf({ $schema: "https://json-schema.org/draft/2019-09/schema" })).toBe("2019-09");
    const draft7 = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      required: ["id"],
    };
    expect(checkArguments("d7", draft7, {}).ok).toBe(false);
  });

  it("refuses rather than passes when a schema cannot be used", () => {
    const broken = { type: "object", properties: { x: { $ref: "#/nowhere" } } };
    expect(checkArguments("broken", broken, { x: 1 })).toEqual({
      ok: false,
      problems: ["the tool's input schema could not be used"],
    });
  });

  it("keeps a bounded number of compiled validators", () => {
    for (let i = 0; i < 300; i++) {
      expect(checkArguments(`schema-${String(i)}`, { type: "object" }, {}).ok).toBe(true);
    }
  });
});

describe("the per-isolate cache", () => {
  it("serves a value until it expires, then loads again", async () => {
    let now = 0;
    const cache = new TtlCache<string, number>(1000, () => now);
    let loads = 0;
    const load = () => Promise.resolve(++loads);
    expect(await cache.get("k", load)).toBe(1);
    now = 999;
    expect(await cache.get("k", load)).toBe(1);
    now = 1000;
    expect(cache.peek("k")).toBeUndefined();
    expect(await cache.get("k", load)).toBe(2);
    cache.delete("k");
    expect(await cache.get("k", load)).toBe(3);
  });

  it("stores nothing with a zero lifetime, and evicts the oldest entry when full", () => {
    const off = new TtlCache<string, number>(0, () => 0);
    off.set("k", 1);
    expect(off.peek("k")).toBeUndefined();
    const small = new TtlCache<string, number>(1000, () => 0, 2);
    small.set("a", 1);
    small.set("b", 2);
    small.set("c", 3);
    expect([small.peek("a"), small.peek("b"), small.peek("c")]).toEqual([undefined, 2, 3]);
  });
});
