/**
 * Control plane, `/api/*`: read and verify the audit chain. Callers need the admin role.
 * Verification here is bounded per request (the Workers free plan allows 10 ms of CPU); the
 * command-line verifier pages through the whole chain on its own machine.
 */
import { Hono } from "hono";

import { verifyWindow } from "../audit/writer.ts";
import { AuthError, type Principal } from "../auth/token.ts";
import { problem, requestIdFor } from "../core/http.ts";
import type { Deps } from "../deps.ts";

const MAX_RECORDS_PAGE = 500;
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

export function controlRoutes(deps: Deps): Hono<Env> {
  const api = new Hono<Env>();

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
