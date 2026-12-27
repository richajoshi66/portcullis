/**
 * The Worker entry: builds the dependencies from the environment once per isolate, serves
 * HTTP, consumes the audit queue and writes the daily anchor.
 */
import type { Hono } from "hono";

import { createApp } from "./app.ts";
import { appendEvents, writeAnchor } from "./audit/writer.ts";
import type { AuditEvent } from "./audit/event.ts";
import { createAuthenticator } from "./auth/token.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { problem } from "./core/http.ts";
import { log } from "./core/log.ts";
import type { Deps } from "./deps.ts";
import { D1Approvals } from "./ports/cloudflare/d1-approvals.ts";
import { D1AuditStore } from "./ports/cloudflare/d1-audit-store.ts";
import { D1PolicyStore } from "./ports/cloudflare/d1-policy-store.ts";
import { D1ToolCatalog } from "./ports/cloudflare/d1-tool-catalog.ts";
import { durableRateLimiter, type RateLimiterObject } from "./ports/cloudflare/rate-limiter.ts";
import { queueSink } from "./ports/cloudflare/queue-sink.ts";
import { R2AnchorStore } from "./ports/cloudflare/r2-anchor-store.ts";
import { durableSessions, type SessionObject } from "./ports/cloudflare/session-store.ts";

export interface Env {
  readonly DB: D1Database;
  readonly AUDIT_QUEUE: Queue<AuditEvent>;
  readonly AUDIT_ANCHORS: R2Bucket;
  readonly RATE_LIMITER: DurableObjectNamespace<RateLimiterObject>;
  readonly SESSIONS: DurableObjectNamespace<SessionObject>;
  readonly [variable: string]: unknown;
}

export { RateLimiterObject } from "./ports/cloudflare/rate-limiter.ts";
export { SessionObject } from "./ports/cloudflare/session-store.ts";

let built: { readonly env: Env; readonly deps: Deps; readonly app: Hono } | undefined;

function depsFor(env: Env): Deps {
  const config = loadConfig(env);
  const audit = new D1AuditStore(env.DB);
  return {
    config,
    authenticate: createAuthenticator(config.auth),
    fetcher: (request) => fetch(request),
    audit: queueSink(env.AUDIT_QUEUE),
    store: audit,
    calls: audit,
    anchors: new R2AnchorStore(env.AUDIT_ANCHORS),
    policies: new D1PolicyStore(env.DB),
    catalog: new D1ToolCatalog(env.DB),
    rateLimit: durableRateLimiter(env.RATE_LIMITER),
    sessions: durableSessions(env.SESSIONS),
    approvals: new D1Approvals(env.DB),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    clock: () => Date.now(),
    newId: () => crypto.randomUUID(),
  };
}

function build(env: Env): { deps: Deps; app: Hono } {
  if (built?.env !== env) {
    const deps = depsFor(env);
    built = { env, deps, app: createApp(deps) };
  }
  return built;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    let app: Hono;
    try {
      ({ app } = build(env));
    } catch (error) {
      if (error instanceof ConfigError) {
        log("error", "refusing to serve: invalid configuration", { error: error.message });
        return problem(503, "misconfigured", "the gateway is not configured", crypto.randomUUID());
      }
      throw error;
    }
    return app.fetch(request, env, ctx);
  },

  async queue(batch, env, _ctx): Promise<void> {
    const { deps } = build(env);
    try {
      const appended = await appendEvents(
        deps.store,
        batch.messages.map((message) => message.body),
      );
      batch.ackAll();
      log("info", "audit batch appended", { received: batch.messages.length, appended });
    } catch (error) {
      log("error", "audit batch failed; retrying", {
        error: error instanceof Error ? error.message : String(error),
      });
      batch.retryAll({ delaySeconds: 2 });
    }
  },

  async scheduled(controller, env, _ctx): Promise<void> {
    const { deps } = build(env);
    const anchor = await writeAnchor(deps.store, deps.anchors, new Date(controller.scheduledTime));
    log("info", "audit anchor written", { seq: anchor?.seq ?? null, date: anchor?.date ?? null });
  },
} satisfies ExportedHandler<Env, AuditEvent>;
