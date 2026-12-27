import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { encodeEvent, SseReader, type SseEvent } from "../../src/protocol/sse.ts";
import { readToolList, withTools } from "../../src/protocol/tools.ts";

const STREAM =
  ': comment\r\nevent: message\r\nid: 1\r\ndata: {"a":\r\ndata:1}\r\n\r\n' +
  "retry: 5\ndata: second\n\ndata\n\nfield-without-colon\n\n";

describe("the event-stream reader", () => {
  it("joins data lines per event, keeps each event's id, and ignores other fields", () => {
    expect(new SseReader().push(STREAM)).toEqual([
      { data: '{"a":\n1}', id: "1" },
      { data: "second", id: null },
      { data: "", id: null },
    ]);
  });

  it("writes events that read back as they were", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            data: fc.string().map((text) => text.replace(/\r/g, "")),
            id: fc.option(fc.string().filter((text) => !/[\r\n\0]/.test(text))),
          }),
          { maxLength: 5 },
        ),
        (events: SseEvent[]) => {
          expect(new SseReader().push(events.map(encodeEvent).join(""))).toEqual(events);
        },
      ),
    );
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
            events.push(...reader.push(STREAM.slice(points[i - 1], points[i])).map((e) => e.data));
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
    expect(reader.push("\r\n")).toEqual([{ data: "x", id: null }]);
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
        definition: {
          name: "a",
          inputSchema: { type: "object" },
          title: "A",
          description: "d",
          annotations: { readOnlyHint: true },
        },
      },
      {
        name: "b",
        title: null,
        description: null,
        inputSchema: { type: "object" },
        annotations: null,
        definition: { name: "b", inputSchema: { type: "object" }, title: 3 },
      },
    ]);
  });

  it("replaces the list and keeps the rest of the answer", () => {
    const message = { jsonrpc: "2.0", id: 4, result: { tools: [{ name: "a" }], nextCursor: "c2" } };
    expect(withTools(message, [{ name: "b" }])).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { tools: [{ name: "b" }], nextCursor: "c2" },
    });
    expect(message.result.tools).toEqual([{ name: "a" }]);
  });

  it("ignores answers to other requests and answers without a list", () => {
    expect(readToolList(answer([], 5), 4)).toBeNull();
    expect(readToolList({ jsonrpc: "2.0", id: 4, error: { code: 1 } }, 4)).toBeNull();
    expect(readToolList(answer("nope"), 4)).toBeNull();
    expect(readToolList(null, 4)).toBeNull();
  });
});
