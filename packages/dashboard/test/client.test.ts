import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, callsUrl, fetchCalls, isCall } from "../src/api/client.ts";
import { NO_FILTERS } from "../src/api/types.ts";
import { call } from "./calls.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function respond(response: Response | Error | DOMException) {
  const fetchMock = vi.fn(() =>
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
