/** The gateway's HTTP surface: the proxied MCP endpoint, the control plane, health, metadata. */
import { Hono } from "hono";

import { problem, requestIdFor } from "./core/http.ts";
import { log } from "./core/log.ts";
import { controlRoutes } from "./control/routes.ts";
import type { Deps } from "./deps.ts";
import { CatalogView } from "./gate/catalog.ts";
import type { Gate } from "./gate/decide.ts";
import { PolicySource } from "./gate/policy-source.ts";
import { handleMcp, resourceUri } from "./proxy/data-plane.ts";

/** How often a held call checks whether a person has decided. */
const APPROVAL_POLL_MS = 1000;

/** The decision pipeline, with its per-isolate caches. Built once per app, so once per isolate. */
export function createGate(deps: Deps): Gate {
  const ttl = deps.config.cacheTtlMs;
  return {
    policies: new PolicySource(deps.policies, ttl, deps.clock),
    catalog: new CatalogView(deps.catalog, ttl, deps.clock),
    rateLimit: deps.rateLimit,
    sessions: deps.sessions,
    sessionIdleMs: deps.config.sessionIdleMs,
    approvals: deps.approvals,
    approvalWaitMs: deps.config.approvalWaitMs,
    approvalPollMs: APPROVAL_POLL_MS,
    sleep: deps.sleep,
    clock: deps.clock,
    newId: deps.newId,
  };
}

export function createApp(deps: Deps): Hono {
  const app = new Hono();
  const gate = createGate(deps);

  app.get("/health", (c) => c.json({ status: "ok" }));

  // OAuth 2.0 Protected Resource Metadata (RFC 9728), which MCP 2026-07-28 requires of servers.
  app.get("/.well-known/oauth-protected-resource/mcp/:upstream", (c) => {
    const upstream = c.req.param("upstream");
    if (!deps.config.upstreams.has(upstream)) {
      return problem(404, "not_found", "unknown upstream", requestIdFor(null, deps.newId));
    }
    return c.json({
      resource: resourceUri(deps.config.publicUrl, upstream),
      authorization_servers: [deps.config.auth.issuer],
      bearer_methods_supported: ["header"],
      resource_name: `Portcullis: ${upstream}`,
    });
  });

  app.on(["POST", "GET", "DELETE", "PUT", "PATCH"], "/mcp/:upstream", (c) =>
    handleMcp(deps, gate, c.req.param("upstream"), c.req.raw, (work) => {
      c.executionCtx.waitUntil(work);
    }),
  );

  app.route("/api", controlRoutes(deps, gate));

  app.notFound((c) =>
    problem(
      404,
      "not_found",
      "no such route",
      requestIdFor(c.req.header("x-request-id") ?? null, deps.newId),
    ),
  );
  app.onError((error, c) => {
    const requestId = requestIdFor(c.req.header("x-request-id") ?? null, deps.newId);
    log("error", "unhandled error", { requestId, error: error.name });
    return problem(500, "internal_error", "something went wrong", requestId);
  });
  return app;
}
