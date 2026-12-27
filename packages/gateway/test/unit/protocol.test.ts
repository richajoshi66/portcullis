import { describe, expect, it } from "vitest";

import {
  ErrorCode,
  MODERN_REVISION,
  decodeHeaderValue,
  parseMessage,
  readToolCall,
  type HeaderLookup,
} from "../../src/protocol/mcp.ts";

const META = { "io.modelcontextprotocol/protocolVersion": MODERN_REVISION };

function headers(values: Record<string, string>): HeaderLookup {
  const lower = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase()) ?? null;
}

const modernCall = (name = "notes.search", headerName = name) => ({
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name, arguments: { query: "q" }, _meta: META },
  }),
  header: headers({
    "MCP-Protocol-Version": MODERN_REVISION,
    "Mcp-Method": "tools/call",
    "Mcp-Name": headerName,
  }),
});

function errorOf(result: ReturnType<typeof parseMessage>) {
  if (result.ok) {
    throw new Error("expected a protocol error");
  }
  return result.error;
}

describe("parseMessage", () => {
  it("accepts a 2026-07-28 tools/call whose headers match its body", () => {
    const { body, header } = modernCall();
    const result = parseMessage(body, header);
    expect(result).toEqual({
      ok: true,
      message: {
        kind: "request",
        id: 7,
        method: "tools/call",
        params: JSON.parse(body).params,
        era: "modern",
        revision: MODERN_REVISION,
      },
    });
  });

  it("refuses a tool name in Mcp-Name that differs from the body, so policy cannot be steered by headers", () => {
    const { body, header } = modernCall("notes.delete", "notes.search");
    expect(errorOf(parseMessage(body, header))).toMatchObject({
      status: 400,
      code: ErrorCode.HeaderMismatch,
      id: 7,
    });
  });

  it.each([
    [
      "a missing Mcp-Method",
      { "MCP-Protocol-Version": MODERN_REVISION, "Mcp-Name": "notes.search" },
    ],
    [
      "a different Mcp-Method",
      {
        "MCP-Protocol-Version": MODERN_REVISION,
        "Mcp-Method": "tools/list",
        "Mcp-Name": "notes.search",
      },
    ],
    ["a missing Mcp-Name", { "MCP-Protocol-Version": MODERN_REVISION, "Mcp-Method": "tools/call" }],
    ["a missing MCP-Protocol-Version", { "Mcp-Method": "tools/call", "Mcp-Name": "notes.search" }],
  ])("refuses a 2026-07-28 request with %s", (_label, values) => {
    const { body } = modernCall();
    expect(errorOf(parseMessage(body, headers(values))).code).toBe(ErrorCode.HeaderMismatch);
  });

  it("decodes a base64 sentinel in Mcp-Name before comparing it", () => {
    const name = "notizen.suche-ü";
    const encoded = `=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode(name)))}?=`;
    const { body, header } = modernCall(name, encoded);
    expect(parseMessage(body, header).ok).toBe(true);
  });

  it("checks Mcp-Name against params.uri for resources/read", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: "r1",
      method: "resources/read",
      params: { uri: "file:///a", _meta: META },
    });
    const ok = headers({
      "MCP-Protocol-Version": MODERN_REVISION,
      "Mcp-Method": "resources/read",
      "Mcp-Name": "file:///a",
    });
    const wrong = headers({
      "MCP-Protocol-Version": MODERN_REVISION,
      "Mcp-Method": "resources/read",
      "Mcp-Name": "file:///b",
    });
    expect(parseMessage(body, ok).ok).toBe(true);
    expect(errorOf(parseMessage(body, wrong)).code).toBe(ErrorCode.HeaderMismatch);
  });

  it("refuses a revision it does not serve, naming the ones it does", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2027-01-01" } },
    });
    const error = errorOf(
      parseMessage(
        body,
        headers({ "MCP-Protocol-Version": "2027-01-01", "Mcp-Method": "tools/list" }),
      ),
    );
    expect(error).toMatchObject({ status: 400, code: ErrorCode.UnsupportedProtocolVersion });
    expect(error.data?.["supported"]).toContain(MODERN_REVISION);
  });

  it("refuses a non-string revision claim and a modern header without the claim", () => {
    const badClaim = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": 2026 } },
    });
    expect(errorOf(parseMessage(badClaim, headers({}))).code).toBe(ErrorCode.InvalidParams);
    const noClaim = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(
      errorOf(parseMessage(noClaim, headers({ "MCP-Protocol-Version": MODERN_REVISION }))).code,
    ).toBe(ErrorCode.InvalidParams);
  });

  it("treats a request without a claim as 2025-era, using its header or the 2025-03-26 default", () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(parseMessage(body, headers({ "MCP-Protocol-Version": "2025-11-25" }))).toMatchObject({
      ok: true,
      message: { era: "legacy", revision: "2025-11-25" },
    });
    expect(parseMessage(body, headers({}))).toMatchObject({
      ok: true,
      message: { era: "legacy", revision: "2025-03-26" },
    });
    expect(
      errorOf(parseMessage(body, headers({ "MCP-Protocol-Version": "2024-11-05" }))).code,
    ).toBe(ErrorCode.UnsupportedProtocolVersion);
  });

  it("passes the initialize handshake on with the revision the client asked for", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {} },
    });
    expect(parseMessage(body, headers({}))).toMatchObject({
      ok: true,
      message: { kind: "request", era: "legacy", revision: "2025-11-25" },
    });
    const missing = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    expect(errorOf(parseMessage(missing, headers({}))).code).toBe(ErrorCode.InvalidParams);
  });

  it("classifies notifications and 2025-era posted responses", () => {
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(parseMessage(note, headers({ "MCP-Protocol-Version": "2025-11-25" }))).toMatchObject({
      ok: true,
      message: { kind: "notification" },
    });
    const response = JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} });
    expect(parseMessage(response, headers({ "MCP-Protocol-Version": "2025-11-25" }))).toMatchObject(
      { ok: true, message: { kind: "response", id: 4 } },
    );
    expect(
      errorOf(parseMessage(response, headers({ "MCP-Protocol-Version": MODERN_REVISION }))).code,
    ).toBe(ErrorCode.InvalidRequest);
  });

  it.each([
    ["text that is not JSON", "{nope", ErrorCode.ParseError],
    ["a batch", "[]", ErrorCode.InvalidRequest],
    [
      "a message without jsonrpc 2.0",
      JSON.stringify({ id: 1, method: "x" }),
      ErrorCode.InvalidRequest,
    ],
    [
      "a message with neither method nor result",
      JSON.stringify({ jsonrpc: "2.0", id: 1 }),
      ErrorCode.InvalidRequest,
    ],
    [
      "a non-string method",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: 5 }),
      ErrorCode.InvalidRequest,
    ],
    [
      "a fractional id",
      JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "x" }),
      ErrorCode.InvalidRequest,
    ],
    [
      "array params",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x", params: [] }),
      ErrorCode.InvalidRequest,
    ],
  ])("refuses %s", (_label, body, code) => {
    expect(errorOf(parseMessage(body, headers({}))).code).toBe(code);
  });
});

describe("decodeHeaderValue", () => {
  it("returns plain values unchanged and null for a malformed sentinel", () => {
    expect(decodeHeaderValue("tools/call")).toBe("tools/call");
    expect(decodeHeaderValue("=?base64?/w==?=")).toBeNull();
  });
});

describe("readToolCall", () => {
  const request = (params: unknown) => {
    const result = parseMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
      () => null,
    );
    if (!result.ok) {
      throw new Error("setup");
    }
    return result.message;
  };

  it("reads the tool name and arguments, defaulting arguments to an empty object", () => {
    expect(readToolCall(request({ name: "a", arguments: { x: 1 } }))).toEqual({
      ok: true,
      call: { name: "a", arguments: { x: 1 } },
    });
    expect(readToolCall(request({ name: "a" }))).toEqual({
      ok: true,
      call: { name: "a", arguments: {} },
    });
  });

  it("refuses a missing name, non-object arguments and other methods", () => {
    expect(readToolCall(request({ arguments: {} }))).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidParams },
    });
    expect(readToolCall(request({ name: "a", arguments: "x" }))).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidParams },
    });
    const list = parseMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }),
      () => null,
    );
    if (!list.ok) {
      throw new Error("setup");
    }
    expect(readToolCall(list.message)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.InvalidRequest, id: null },
    });
  });
});
