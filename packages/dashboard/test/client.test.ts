import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiError,
  GATEWAY,
  approveTool,
  callsUrl,
  decideApproval,
  fetchApprovals,
  fetchCalls,
  fetchTool,
  fetchTools,
  isApproval,
  isCall,
  isTool,
} from "../src/api/client.ts";
import { NO_FILTERS } from "../src/api/types.ts";
import { approval, call, tool } from "./calls.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function respond(response: Response | Error | DOMException) {
  const fetchMock = vi.fn((_path: string, _init?: RequestInit) =>
    response instanceof Response ? Promise.resolve(response) : Promise.reject(response),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("the API client", () => {
  it("asks for the newest page, or everything after a cursor, with the filters", () => {
    expect(callsUrl(NO_FILTERS, null)).toBe("/api/calls?limit=100");
    expect(callsUrl({ decision: "deny", tool: " notes.delete ", principal: "agent-2" }, 41)).toBe(
      "/api/calls?limit=500&after=41&decision=deny&tool=notes.delete&principal=agent-2",
    );
  });

  it("sends the token and returns checked calls", async () => {
    const fetchMock = respond(Response.json({ calls: [call(1), call(2)] }));
    const calls = await fetchCalls("tok", NO_FILTERS, null);
    expect(calls.map((c) => c.seq)).toEqual([1, 2]);
    expect(fetchMock).toHaveBeenCalledWith("/api/calls?limit=100", {
      method: "GET",
      headers: { authorization: "Bearer tok", accept: "application/json" },
    });
  });

  it.each([
    [401, "The token was refused. Sign in again.", true],
    [403, "This token does not have the admin role.", true],
    [500, "The gateway answered 500.", false],
  ])("turns HTTP %i into an ApiError", async (status, message, unauthorized) => {
    respond(new Response("{}", { status }));
    const error = await fetchCalls("tok", NO_FILTERS, null).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, message, unauthorized });
  });

  it("reports an unreachable gateway, and passes cancellation through", async () => {
    respond(new TypeError("Failed to fetch"));
    await expect(fetchCalls("tok", NO_FILTERS, null)).rejects.toMatchObject({ status: 0 });
    respond(new DOMException("aborted", "AbortError"));
    await expect(
      fetchCalls("tok", NO_FILTERS, null, new AbortController().signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([
    ["not json"],
    [JSON.stringify({ calls: [{ seq: 1 }] })],
    [JSON.stringify({ rows: [] })],
  ])("refuses an answer that is not a list of calls: %s", async (body) => {
    respond(new Response(body, { status: 200 }));
    await expect(fetchCalls("tok", NO_FILTERS, null)).rejects.toMatchObject({
      status: 0,
      message: "The gateway's answer was not a list of calls.",
    });
  });

  it("checks every field of a call", () => {
    expect(isCall(call(1))).toBe(true);
    expect(isCall({ ...call(1), decision: "maybe" })).toBe(false);
    expect(isCall({ ...call(1), policyVersion: "3" })).toBe(false);
    expect(isCall({ ...call(1), tool: 5 })).toBe(false);
    expect(isCall(null)).toBe(false);
  });
});

describe("the approvals and tools requests", () => {
  it("lists pending approvals and checks each one", async () => {
    const fetchMock = respond(Response.json({ approvals: [approval("ap_1")] }));
    expect((await fetchApprovals("tok")).map((a) => a.id)).toEqual(["ap_1"]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/approvals?status=pending");
    respond(Response.json({ approvals: [{ ...approval("ap_1"), labels: "x" }] }));
    await expect(fetchApprovals("tok")).rejects.toMatchObject({ status: 0 });
    expect(isApproval({ ...approval("ap_1"), arguments: [] })).toBe(false);
    expect(isApproval({ ...approval("ap_1"), arguments: null })).toBe(true);
  });

  it("posts a decision, with the note only when there is one", async () => {
    const fetchMock = respond(Response.json({ approval: approval("ap_1", { status: "denied" }) }));
    const decided = await decideApproval("tok", "ap/1", "deny", "  not now ");
    expect(decided.status).toBe("denied");
    expect(fetchMock).toHaveBeenCalledWith("/api/approvals/ap%2F1", {
      method: "POST",
      headers: {
        authorization: "Bearer tok",
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ decision: "deny", note: "not now" }),
    });
    const again = respond(Response.json({ approval: approval("ap_1", { status: "approved" }) }));
    await decideApproval("tok", "ap_1", "approve", "   ");
    expect(again.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ decision: "approve" }));
  });

  it.each([
    [409, {}, "This request was already decided, or it lapsed.", false],
    [404, {}, "This request no longer exists.", false],
    [403, { error: { code: "own_call" } }, "You cannot decide on your own call.", false],
    [403, { error: { code: "forbidden" } }, "This token does not have the admin role.", true],
  ])("explains HTTP %i on a decision", async (status, body, message, unauthorized) => {
    respond(Response.json(body, { status }));
    const error = await decideApproval("tok", "ap_1", "approve", "").catch((e: unknown) => e);
    expect(error).toMatchObject({ status, message, unauthorized });
  });

  it("lists tools, reads one with its versions, and pins a version", async () => {
    respond(Response.json({ tools: [tool("search")] }));
    expect((await fetchTools("tok")).map((t) => t.name)).toEqual(["search"]);

    const version = {
      hash: "h2",
      definition: { name: "search" },
      firstSeen: "2027-01-04T09:00:00Z",
    };
    const read = respond(Response.json({ tool: tool("search"), versions: [version] }));
    const detail = await fetchTool("tok", "my notes", "search");
    expect(detail.versions).toEqual([version]);
    expect(read.mock.calls[0]?.[0]).toBe("/api/tools/my%20notes/search");

    const pin = respond(Response.json({ tool: tool("search", { hash: "h2" }) }));
    expect((await approveTool("tok", "notes", "search", "h2")).hash).toBe("h2");
    expect(pin.mock.calls[0]?.[0]).toBe("/api/tools/notes/search/approve");

    respond(Response.json({ tool: tool("search"), versions: [{ hash: "h2" }] }));
    await expect(fetchTool("tok", "notes", "search")).rejects.toMatchObject({ status: 0 });
    respond(Response.json({}, { status: 404 }));
    await expect(approveTool("tok", "notes", "search", "zz")).rejects.toMatchObject({
      status: 404,
      message: "The gateway no longer knows this version.",
    });
    expect(isTool({ ...tool("search"), status: "unknown" })).toBe(false);
  });

  it("puts every request behind one object that tests can replace parts of", () => {
    expect(GATEWAY.calls).toBe(fetchCalls);
    expect(Object.keys(GATEWAY).sort()).toEqual(
      ["approvals", "approveTool", "calls", "decide", "tool", "tools"].sort(),
    );
  });
});
