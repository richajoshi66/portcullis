/**
 * Control plane, `/api/*`: read and replace the policy, list the tool catalog and approve
 * changed tools, decide held calls, read the calls feed, read and verify the audit chain. Callers need the admin role.
 * Verification here is bounded per request (the Workers free plan allows 10 ms of CPU); the
 * command-line verifier pages through the whole chain on its own machine.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { sha256Hex } from "../audit/chain.ts";
import type {
  ApprovalEvent,
  AuditEvent,
  Decision,
  PolicyEvent,
  ToolEvent,
} from "../audit/event.ts";
import type { ApprovalStatus } from "../ports/approvals.ts";
import { verifyWindow } from "../audit/writer.ts";
import { AuthError, type Principal } from "../auth/token.ts";
import { problem, requestIdFor } from "../core/http.ts";
import type { Deps } from "../deps.ts";
import type { Gate } from "../gate/decide.ts";
import { log } from "../core/log.ts";
import { compilePolicy } from "../policy/compile.ts";
import { MAX_POLICY_BYTES } from "../policy/document.ts";
import { isUpstreamName } from "../config.ts";

const POLICY_MEDIA = /^(application\/(x-)?yaml|text\/(x-)?yaml|text\/plain)\s*(;|$)/i;

const MAX_RECORDS_PAGE = 500;
const DEFAULT_CALLS_PAGE = 100;
const MAX_CALLS_PAGE = 500;
const DECISIONS: ReadonlySet<string> = new Set(["allow", "deny", "rate_limited", "reject", "held"]);
const MAX_VERIFY_WINDOW = 1000;

type Env = { Variables: { requestId: string; principal: Principal } };

function nonNegativeInt(value: string | undefined, fallback: number, max: number): number | null {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d{1,9}$/.test(value)) {
    return null;
  }
  return Math.min(Number(value), max);
}

const TOOL_STATUSES: ReadonlySet<string> = new Set(["active", "quarantined"]);
const APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "denied",
  "used",
  "expired",
]);
const MAX_APPROVALS_PAGE = 200;
const MAX_NOTE = 500;
const HASH = /^[0-9a-f]{64}$/;

export function controlRoutes(deps: Deps, gate: Gate): Hono<Env> {
  const api = new Hono<Env>();

  /** Queue an administrator's change for the audit chain. The change has happened either way. */
  const auditChange = async (event: AuditEvent): Promise<void> => {
    try {
      await deps.audit(event);
    } catch (error) {
      log("error", "administrative change not queued for audit", {
        requestId: event.requestId,
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  api.use(async (c, next) => {
    const requestId = requestIdFor(c.req.header("x-request-id") ?? null, deps.newId);
    c.set("requestId", requestId);
    let principal: Principal;
    try {
      principal = await deps.authenticate(c.req.header("authorization") ?? null, []);
    } catch (error) {
      if (error instanceof AuthError) {
        return problem(401, "unauthorized", error.message, requestId, {
          "www-authenticate": "Bearer",
        });
      }
      throw error;
    }
    if (!principal.roles.includes(deps.config.auth.adminRole)) {
      return problem(403, "forbidden", "the control plane needs the admin role", requestId);
    }
    c.set("principal", principal);
    await next();
    c.header("x-request-id", requestId);
  });

  api.get("/policies", async (c) => {
    const stored = await deps.policies.latest();
    if (stored === null) {
      return problem(
        404,
        "no_policy",
        "no policy has been set; every call is denied",
        c.get("requestId"),
      );
    }
    return c.json(stored);
  });

  api.put(
    "/policies",
    bodyLimit({
      maxSize: MAX_POLICY_BYTES,
      onError: (c) =>
        problem(
          413,
          "too_large",
          `a policy is at most ${String(MAX_POLICY_BYTES)} bytes`,
          c.get("requestId") as string,
        ),
    }),
    async (c) => {
      const requestId = c.get("requestId");
      if (!POLICY_MEDIA.test(c.req.header("content-type") ?? "")) {
        return problem(
          415,
          "unsupported_media_type",
          "send the policy as application/yaml",
          requestId,
        );
      }
      const source = await c.req.text();
      // Compile before storing: a policy that would not compile is never in force.
      const checked = compilePolicy(source, 0);
      if (!checked.ok) {
        return c.json(
          {
            error: {
              code: "invalid_policy",
              message: `the policy has ${String(checked.issues.length)} problem(s)`,
              request_id: requestId,
            },
            issues: checked.issues,
          },
          422,
          { "x-request-id": requestId },
        );
      }
      const principal = c.get("principal");
      const stored = await deps.policies.save({
        source,
        digest: await sha256Hex(source),
        createdAt: new Date(deps.clock()).toISOString(),
        createdBy: principal.subject,
      });
      gate.policies.replaced({ ...checked.value, version: stored.version });
      const event: PolicyEvent = {
        v: 1,
        type: "policy",
        id: deps.newId(),
        at: stored.createdAt,
        requestId,
        principal: principal.subject,
        version: stored.version,
        digest: stored.digest,
      };
      await auditChange(event);
      return c.json(
        { version: stored.version, digest: stored.digest, createdAt: stored.createdAt },
        201,
      );
    },
  );

  api.get("/calls", async (c) => {
    const requestId = c.get("requestId");
    const after = c.req.query("after");
    const afterSeq = after === undefined ? null : nonNegativeInt(after, 0, Number.MAX_SAFE_INTEGER);
    const limit = nonNegativeInt(c.req.query("limit"), DEFAULT_CALLS_PAGE, MAX_CALLS_PAGE);
    const decision = c.req.query("decision") ?? null;
    if (afterSeq === null && after !== undefined) {
      return problem(400, "bad_request", "after must be a non-negative integer", requestId);
    }
    if (limit === null || limit === 0) {
      return problem(400, "bad_request", "limit must be a positive integer", requestId);
    }
    if (decision !== null && !DECISIONS.has(decision)) {
      return problem(
        400,
        "bad_request",
        "decision must be allow, deny, rate_limited, reject or held",
        requestId,
      );
    }
    const text = (name: string): string | null => {
      const value = c.req.query(name);
      return value === undefined || value === "" ? null : value.slice(0, 200);
    };
    const calls = await deps.calls.calls({
      after: afterSeq,
      limit,
      decision: decision as Decision | null,
      tool: text("tool"),
      principal: text("principal"),
      upstream: text("upstream"),
    });
    return c.json({ calls });
  });

  api.get("/calls/:id", async (c) => {
    const call = await deps.calls.call(c.req.param("id"));
    if (call === null) {
      return problem(404, "not_found", "no call with that id", c.get("requestId"));
    }
    const [record] = await deps.store.page(call.seq - 1, 1);
    return c.json({ call, record: record?.seq === call.seq ? record : null });
  });

  api.get("/tools", async (c) => {
    const upstream = c.req.query("upstream") ?? null;
    const status = c.req.query("status") ?? null;
    if (status !== null && !TOOL_STATUSES.has(status)) {
      return problem(
        400,
        "bad_request",
        "status must be active or quarantined",
        c.get("requestId"),
      );
    }
    return c.json({
      tools: await gate.catalog.list(upstream, status as "active" | "quarantined" | null),
    });
  });

  api.get("/tools/:upstream/:name", async (c) => {
    const { upstream, name } = c.req.param();
    const tool = isUpstreamName(upstream) ? await gate.catalog.find(upstream, name) : null;
    if (tool === null) {
      return problem(404, "not_found", "no such tool", c.get("requestId"));
    }
    return c.json({ tool, versions: await gate.catalog.versions(upstream, name) });
  });

  api.post(
    "/tools/:upstream/:name/approve",
    bodyLimit({
      maxSize: 1024,
      onError: (c) =>
        problem(413, "too_large", "the request body is too large", c.get("requestId") as string),
    }),
    async (c) => {
      const requestId = c.get("requestId");
      const { upstream, name } = c.req.param();
      const body = (await c.req.json().catch(() => null)) as { hash?: unknown } | null;
      const hash = body?.hash;
      if (typeof hash !== "string" || !HASH.test(hash)) {
        return problem(
          400,
          "bad_request",
          'send {"hash": "…"}, the SHA-256 of the version to approve',
          requestId,
        );
      }
      const tool = isUpstreamName(upstream)
        ? await gate.catalog.approve(upstream, name, hash)
        : null;
      if (tool === null) {
        return problem(404, "not_found", "no such tool, or no such version of it", requestId);
      }
      const event: ToolEvent = {
        v: 1,
        type: "tool",
        id: deps.newId(),
        at: new Date(deps.clock()).toISOString(),
        requestId,
        principal: c.get("principal").subject,
        upstream,
        tool: name,
        hash,
      };
      await auditChange(event);
      return c.json({ tool });
    },
  );

  api.get("/approvals", async (c) => {
    const requestId = c.get("requestId");
    const status = c.req.query("status") ?? "pending";
    if (status !== "all" && !APPROVAL_STATUSES.has(status)) {
      return problem(
        400,
        "bad_request",
        "status must be pending, approved, denied, used, expired or all",
        requestId,
      );
    }
    const limit = nonNegativeInt(c.req.query("limit"), 50, MAX_APPROVALS_PAGE);
    if (limit === null || limit === 0) {
      return problem(400, "bad_request", "limit must be a positive integer", requestId);
    }
    const approvals = await deps.approvals.list(
      status === "all" ? null : (status as ApprovalStatus),
      new Date(deps.clock()).toISOString(),
      limit,
    );
    return c.json({ approvals });
  });

  api.get("/approvals/:id", async (c) => {
    const approval = await deps.approvals.get(c.req.param("id"));
    if (approval === null) {
      return problem(404, "not_found", "no such approval request", c.get("requestId"));
    }
    return c.json({ approval });
  });

  api.post(
    "/approvals/:id",
    bodyLimit({
      maxSize: 2048,
      onError: (c) =>
        problem(413, "too_large", "the request body is too large", c.get("requestId") as string),
    }),
    async (c) => {
      const requestId = c.get("requestId");
      const id = c.req.param("id");
      const body = (await c.req.json().catch(() => null)) as {
        decision?: unknown;
        note?: unknown;
      } | null;
      const decision =
        body?.decision === "approve" ? "approved" : body?.decision === "deny" ? "denied" : null;
      const note = body?.note;
      if (
        decision === null ||
        (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE))
      ) {
        return problem(
          400,
          "bad_request",
          `send {"decision": "approve" | "deny", "note"?: text of at most ${String(MAX_NOTE)} characters}`,
          requestId,
        );
      }
      const principal = c.get("principal").subject;
      const existing = await deps.approvals.get(id);
      if (existing === null) {
        return problem(404, "not_found", "no such approval request", requestId);
      }
      // Separation of duties: whoever made the call cannot let it through.
      if (existing.principal === principal) {
        return problem(403, "forbidden", "you cannot decide on your own call", requestId);
      }
      const at = new Date(deps.clock()).toISOString();
      const trimmed = typeof note === "string" && note.trim() !== "" ? note.trim() : null;
      const decided = await deps.approvals.decide(id, decision, principal, trimmed, at);
      if (!decided.ok) {
        return problem(
          409,
          "conflict",
          "this request is no longer pending: it was decided or it lapsed",
          requestId,
        );
      }
      const event: ApprovalEvent = {
        v: 1,
        type: "approval",
        id: deps.newId(),
        at,
        requestId,
        principal,
        approval: id,
        decision,
        note: trimmed,
      };
      await auditChange(event);
      return c.json({ approval: decided.record });
    },
  );

  api.get("/audit/records", async (c) => {
    const after = nonNegativeInt(c.req.query("after"), 0, Number.MAX_SAFE_INTEGER);
    const limit = nonNegativeInt(c.req.query("limit"), MAX_RECORDS_PAGE, MAX_RECORDS_PAGE);
    if (after === null || limit === null || limit === 0) {
      return problem(
        400,
        "bad_request",
        "after and limit must be non-negative integers",
        c.get("requestId"),
      );
    }
    const records = await deps.store.page(after, limit);
    const next = records.length === limit ? (records.at(-1)?.seq ?? null) : null;
    return c.json({ records, next });
  });

  api.get("/audit/anchors", async (c) => c.json({ anchors: await deps.anchors.list() }));

  api.get("/audit/verify", async (c) => {
    const after = nonNegativeInt(c.req.query("after"), 0, Number.MAX_SAFE_INTEGER);
    const limit = nonNegativeInt(c.req.query("limit"), MAX_VERIFY_WINDOW, MAX_VERIFY_WINDOW);
    if (after === null || limit === null || limit === 0) {
      return problem(
        400,
        "bad_request",
        "after and limit must be non-negative integers",
        c.get("requestId"),
      );
    }
    return c.json(await verifyWindow(deps.store, deps.anchors, after, limit));
  });

  return api;
}
