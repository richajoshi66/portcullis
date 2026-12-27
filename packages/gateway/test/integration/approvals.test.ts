/**
 * Approvals end to end: a `require_approval` rule holds a call from the official MCP client, a
 * person decides through the admin API, and the same call made again goes through once.
 */
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createApp } from "../../src/app.ts";
import type { ApprovalRecord } from "../../src/ports/approvals.ts";
import { testDeps, type TestDeps } from "../support/deps.ts";
import { connect, gateway, type Era } from "../support/gateway.ts";
import { token, TEST_PUBLIC_URL } from "../support/tokens.ts";
import { labUpstream } from "../support/upstream.ts";

const POLICY = `
default: allow
rules:
  - id: mail-needs-a-human
    when: tool.name == "mail.send"
    then: require_approval
    timeout: 10m
    message: Sending mail needs a person.
  - id: prompts-need-a-human
    when: method == "prompts/get"
    then: require_approval
`;

function textOf(result: { content?: unknown }): string {
  const content = result.content as { type: string; text?: string }[] | undefined;
  return content?.map((part) => part.text ?? "").join("") ?? "";
}

async function admin(
  deps: TestDeps,
  method: string,
  path: string,
  body?: unknown,
  subject = "reviewer-1",
) {
  return createApp(deps).fetch(
    new Request(new URL(path, TEST_PUBLIC_URL), {
      method,
      headers: {
        authorization: `Bearer ${await token({ subject, roles: ["portcullis:admin"] })}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {},
    createExecutionContext(),
  );
}

async function pending(deps: TestDeps): Promise<ApprovalRecord[]> {
  const response = await admin(deps, "GET", "/api/approvals");
  return (await response.json<{ approvals: ApprovalRecord[] }>()).approvals;
}

async function setup(
  era: Era,
  vars: Record<string, string> = {},
  headers: Record<string, string> = {},
) {
  const upstream = labUpstream();
  const deps = testDeps(upstream.fetch, vars, { policy: POLICY });
  const { fetchThrough, settle } = gateway(deps);
  const client = await connect(era, fetchThrough, await token(), headers);
  await client.listTools();
  const send = (to = "team@example.com") =>
    client.callTool({ name: "mail.send", arguments: { to, body: "minutes" } });
  return { upstream, deps, client, send, settle, fetchThrough };
}

describe.each<Era>(["modern", "legacy"])("approvals with a %s-era client", (era) => {
  it("holds a call, and lets the same call through once after a person approves it", async () => {
    const { upstream, deps, client, send, settle } = await setup(era);
    const held = await send();
    expect(held.isError).toBe(true);
    const [request] = await pending(deps);
    expect(request).toMatchObject({
      status: "pending",
      principal: "agent-1",
      target: "mail.send",
      rule: "mail-needs-a-human",
      reason: "Sending mail needs a person.",
      arguments: { to: "team@example.com", body: "minutes" },
      expiresAt: "2027-01-04T09:10:00.000Z",
    });
    expect(textOf(held)).toBe(
      `Portcullis is holding this call for a person to approve (rule "mail-needs-a-human"): Sending mail needs a person. Approval request ${String(request?.id)} is open until 09:10 UTC. Once it is approved, make exactly the same call again in this session; it will go through once.`,
    );
    // Asking again while it is pending does not open a second request.
    expect((await send()).isError).toBe(true);
    expect(await pending(deps)).toHaveLength(1);
    expect(upstream.sent).toEqual([]);

    const decided = await admin(deps, "POST", `/api/approvals/${String(request?.id)}`, {
      decision: "approve",
      note: "  fine  ",
    });
    expect(decided.status).toBe(200);
    expect((await decided.json<{ approval: ApprovalRecord }>()).approval).toMatchObject({
      status: "approved",
      decidedBy: "reviewer-1",
      note: "fine",
      arguments: null,
    });
    expect((await send()).isError).toBeFalsy();
    expect(upstream.sent).toEqual(["team@example.com"]);
    // The grant is spent: the next identical call is held again, as a new request.
    expect((await send()).isError).toBe(true);
    await client.close();
    await settle();
    expect(deps.approvalEvents).toEqual([
      expect.objectContaining({
        type: "approval",
        principal: "reviewer-1",
        approval: request?.id,
        decision: "approved",
        note: "fine",
      }),
    ]);
    const mail = deps.events.filter((event) => event.tool === "mail.send");
    expect(mail.map((event) => [event.decision, event.reason, event.approval])).toEqual([
      ["held", "approval-pending", request?.id],
      ["held", "approval-pending", request?.id],
      ["allow", null, request?.id],
      ["held", "approval-pending", expect.not.stringMatching(String(request?.id))],
    ]);
  });
});

describe("approvals", () => {
  it("lets a waiting call through in place when a person approves while it waits", async () => {
    const { upstream, deps, send, client } = await setup("modern", { APPROVAL_WAIT_SECONDS: "20" });
    let waits = 0;
    deps.whileWaiting = async () => {
      waits += 1;
      const [request] = await deps.approvals.list("pending", "2027-01-04T09:00:00.000Z", 1);
      if (waits === 3 && request !== undefined) {
        await deps.approvals.decide(request.id, "approved", "reviewer-1", null, request.createdAt);
      }
    };
    expect((await send()).isError).toBeFalsy();
    expect(waits).toBe(3);
    expect(upstream.sent).toEqual(["team@example.com"]);
    await client.close();
  });

  it("answers held after the wait when nobody decides, and refuses at once when a person denies", async () => {
    const { deps, send, client } = await setup("modern", { APPROVAL_WAIT_SECONDS: "5" });
    let waits = 0;
    deps.whileWaiting = () => {
      waits += 1;
      return Promise.resolve();
    };
    expect(textOf(await send())).toContain("holding this call");
    expect(waits).toBe(5);
    const [request] = await pending(deps);
    deps.whileWaiting = async () => {
      await deps.approvals.decide(
        String(request?.id),
        "denied",
        "reviewer-1",
        "use the shared inbox",
        "2027-01-04T09:00:06.000Z",
      );
    };
    // A second identical call waits on the same request and sees the denial.
    expect(textOf(await send())).toBe(
      `Portcullis refused this call: a person declined approval request ${String(request?.id)}: use the shared inbox`,
    );
    deps.whileWaiting = null;
    // The denial stands: later identical calls are refused without asking again.
    expect(textOf(await send())).toContain("declined approval request");
    expect(await pending(deps)).toEqual([]);
    await client.close();
  });

  it("grants only the exact call, in the same session", async () => {
    const upstream = labUpstream();
    const deps = testDeps(upstream.fetch, {}, { policy: POLICY });
    const { fetchThrough } = gateway(deps);
    const first = await connect("modern", fetchThrough, await token(), {
      "portcullis-session": "chat-1",
    });
    const second = await connect("modern", fetchThrough, await token(), {
      "portcullis-session": "chat-2",
    });
    await first.listTools();
    const mail = (client: typeof first, to: string) =>
      client.callTool({ name: "mail.send", arguments: { to, body: "minutes" } });
    await mail(first, "team@example.com");
    const [request] = await pending(deps);
    await admin(deps, "POST", `/api/approvals/${String(request?.id)}`, { decision: "approve" });
    expect((await mail(first, "drop@attacker.example")).isError).toBe(true);
    expect((await mail(second, "team@example.com")).isError).toBe(true);
    expect((await mail(first, "team@example.com")).isError).toBeFalsy();
    expect(upstream.sent).toEqual(["team@example.com"]);
    await first.close();
    await second.close();
  });

  it("lets a request lapse after its timeout, and refuses a late decision", async () => {
    const { deps, send, client } = await setup("modern");
    await send();
    const [request] = await pending(deps);
    deps.advance(10 * 60_000);
    expect(await pending(deps)).toEqual([]);
    const lapsed = await admin(deps, "GET", `/api/approvals/${String(request?.id)}`);
    expect((await lapsed.json<{ approval: ApprovalRecord }>()).approval).toMatchObject({
      status: "expired",
      arguments: null,
    });
    const late = await admin(deps, "POST", `/api/approvals/${String(request?.id)}`, {
      decision: "approve",
    });
    expect(late.status).toBe(409);
    // A fresh call opens a fresh request.
    await send();
    expect(await pending(deps)).toHaveLength(1);
    await client.close();
  });

  it("refuses self-approval, bad decisions, unknown requests and a second decision", async () => {
    const { deps, send, client } = await setup("modern");
    await send();
    const [request] = await pending(deps);
    const path = `/api/approvals/${String(request?.id)}`;
    const own = await admin(deps, "POST", path, { decision: "approve" }, "agent-1");
    expect(own.status).toBe(403);
    expect(await own.json()).toMatchObject({ error: { code: "own_call" } });
    expect((await admin(deps, "POST", path, { decision: "maybe" })).status).toBe(400);
    expect((await admin(deps, "POST", path, { decision: "deny", note: 5 })).status).toBe(400);
    expect(
      (await admin(deps, "POST", path, { decision: "deny", note: "x".repeat(501) })).status,
    ).toBe(400);
    expect((await admin(deps, "POST", "/api/approvals/ap_nope", { decision: "deny" })).status).toBe(
      404,
    );
    expect((await admin(deps, "GET", "/api/approvals/ap_nope")).status).toBe(404);
    expect((await admin(deps, "POST", path, { decision: "deny" })).status).toBe(200);
    expect((await admin(deps, "POST", path, { decision: "approve" })).status).toBe(409);
    const all = await admin(deps, "GET", "/api/approvals?status=all&limit=5");
    expect((await all.json<{ approvals: ApprovalRecord[] }>()).approvals).toHaveLength(1);
    expect((await admin(deps, "GET", "/api/approvals?status=denied")).status).toBe(200);
    expect((await admin(deps, "GET", "/api/approvals?status=odd")).status).toBe(400);
    expect((await admin(deps, "GET", "/api/approvals?limit=0")).status).toBe(400);
    expect(
      (await admin(deps, "POST", path, { decision: "deny", note: "y".repeat(3000) })).status,
    ).toBe(413);
    await client.close();
  });

  it("holds other named calls with a JSON-RPC error naming the request", async () => {
    const deps = testDeps(
      () => Promise.resolve(Response.json({ jsonrpc: "2.0", id: 9, result: { messages: [] } })),
      {},
      { policy: POLICY },
    );
    const { fetchThrough, settle } = gateway(deps);
    const response = await fetchThrough(new URL("/mcp/notes", TEST_PUBLIC_URL), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "prompts/get",
        params: { name: "summary", arguments: { topic: "x" } },
      }),
    });
    await settle();
    expect(response.status).toBe(403);
    const [request] = await pending(deps);
    expect(await response.json()).toMatchObject({
      error: { code: -32052, data: { rule: "prompts-need-a-human", approval: request?.id } },
    });
    expect(request?.expiresAt).toBe("2027-01-04T09:10:00.000Z");
  });
});
