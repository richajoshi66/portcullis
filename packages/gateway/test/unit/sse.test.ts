import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { SseReader } from "../../src/protocol/sse.ts";
import { readToolList } from "../../src/protocol/tools.ts";

const STREAM =
  ': comment\r\nevent: message\r\nid: 1\r\ndata: {"a":\r\ndata:1}\r\n\r\n' +
  "retry: 5\ndata: second\n\ndata\n\nfield-without-colon\n\n";

describe("the event-stream reader", () => {
  it("joins data lines per event and ignores other fields", () => {
    expect(new SseReader().push(STREAM)).toEqual(['{"a":\n1}', "second", ""]);
  });

  it("gives the same events however the stream is split, even inside CRLF", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: STREAM.length }), { maxLength: 12 }),
        (cuts) => {
          const points = [...new Set([0, ...cuts, STREAM.length])].sort((a, b) => a - b);
          const reader = new SseReader();
          const events: string[] = [];
          for (let i = 1; i < points.length; i++) {
            events.push(...reader.push(STREAM.slice(points[i - 1], points[i])));
          }
          expect(events).toEqual(['{"a":\n1}', "second", ""]);
        },
      ),
    );
  });

  it("keeps an unfinished event until its blank line arrives", () => {
    const reader = new SseReader();
    expect(reader.push("data: x\r")).toEqual([]);
    expect(reader.push("\n")).toEqual([]);
    expect(reader.push("\r\n")).toEqual(["x"]);
  });
});

describe("reading a tool list", () => {
  const answer = (tools: unknown, id: unknown = 4) => ({ jsonrpc: "2.0", id, result: { tools } });

  it("reads each well-formed tool and leaves out the rest", () => {
    const tools = readToolList(
      answer([
        {
          name: "a",
          inputSchema: { type: "object" },
          title: "A",
          description: "d",
          annotations: { readOnlyHint: true },
        },
        { name: "b", inputSchema: { type: "object" }, title: 3 },
        { name: "", inputSchema: {} },
        { name: "no-schema" },
        "junk",
      ]),
      4,
    );
    expect(tools).toEqual([
      {
        name: "a",
        title: "A",
        description: "d",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      },
      {
        name: "b",
        title: null,
        description: null,
        inputSchema: { type: "object" },
        annotations: null,
      },
    ]);
  });

  it("ignores answers to other requests and answers without a list", () => {
    expect(readToolList(answer([], 5), 4)).toBeNull();
    expect(readToolList({ jsonrpc: "2.0", id: 4, error: { code: 1 } }, 4)).toBeNull();
    expect(readToolList(answer("nope"), 4)).toBeNull();
    expect(readToolList(null, 4)).toBeNull();
  });
});
