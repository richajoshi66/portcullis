/**
 * Deciding one named call (`tools/call`, `resources/read`, `prompts/get`), in order:
 *
 * 1. For a tool call, the tool must be in the catalog and not quarantined, and its arguments
 *    must match the input schema of its pinned definition. Failing any of these is a `reject`.
 * 2. A policy must be in force; without one, every call is denied.
 * 3. The policy decides. A `rate_limit` verdict takes a token from its bucket.
 *
 * Everything here fails closed: no policy, a policy that does not compile, a condition that
 * errors, and a tool the gateway has never seen are all refusals.
 */
import type { Principal } from "../auth/token.ts";
import { checkArguments } from "../inspect/schema.ts";
import { evaluate, type CallFacts } from "../policy/evaluate.ts";
import type { RateLimiter } from "../ports/rate-limit.ts";
import type { NamedCall } from "../protocol/mcp.ts";
import { readTool } from "../protocol/tools.ts";
import type { CatalogView } from "./catalog.ts";
import type { PolicySource } from "./policy-source.ts";

export interface Gate {
  readonly policies: PolicySource;
  readonly catalog: CatalogView;
  readonly rateLimit: RateLimiter;
}

export interface Passed {
  readonly pass: true;
  readonly policyVersion: number;
  readonly rule: string | null;
}

export interface Refused {
  readonly pass: false;
  readonly decision: "deny" | "rate_limited" | "reject";
  /** For the audit record: short and free of argument values. */
  readonly reason: string;
  readonly policyVersion: number | null;
  readonly rule: string | null;
  /** For the caller: what happened and what to do about it. */
  readonly message: string;
  readonly retryAfterSeconds: number | null;
}

function refused(
  decision: Refused["decision"],
  reason: string,
  message: string,
  extra: Partial<Pick<Refused, "policyVersion" | "rule" | "retryAfterSeconds">> = {},
): Refused {
  return {
    pass: false,
    decision,
    reason,
    message,
    policyVersion: extra.policyVersion ?? null,
    rule: extra.rule ?? null,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
  };
}

export async function decide(
  gate: Gate,
  principal: Principal,
  upstream: string,
  call: NamedCall,
): Promise<Passed | Refused> {
  const isTool = call.method === "tools/call";
  if (isTool) {
    const entry = await gate.catalog.find(upstream, call.target);
    if (entry === null) {
      return refused(
        "reject",
        "unknown-tool",
        `Portcullis has no definition of the tool "${call.target}" on this server. List the server's tools through the gateway, then call one of them.`,
      );
    }
    if (entry.status === "quarantined") {
      return refused(
        "reject",
        "quarantined",
        `The definition of the tool "${call.target}" changed after it was approved. Portcullis is holding the tool until an administrator reviews the change; use another tool or ask for a review.`,
      );
    }
    const pinned = readTool(entry.definition);
    if (pinned === null) {
      return refused(
        "reject",
        "unknown-tool",
        `Portcullis has no usable definition of "${call.target}".`,
      );
    }
    const check = checkArguments(entry.hash, pinned.inputSchema, call.arguments);
    if (!check.ok) {
      return refused(
        "reject",
        "schema",
        `The arguments do not match the input schema of "${call.target}": ${check.problems.join("; ")}`,
      );
    }
  }

  const active = await gate.policies.active();
  if (active.kind === "none") {
    return refused("deny", "no-policy", "Portcullis denied this call: no policy is set.");
  }
  if (active.kind === "invalid") {
    return refused(
      "deny",
      "policy-invalid",
      "Portcullis denied this call: the policy in force could not be loaded.",
      { policyVersion: active.version },
    );
  }
  const { policy } = active;
  const facts: CallFacts = {
    principal: { subject: principal.subject, roles: principal.roles },
    upstream,
    method: call.method,
    target: call.target,
    tool: { name: isTool ? call.target : "", labels: [] },
    args: call.arguments,
  };
  const verdict = evaluate(policy, facts);
  const version = policy.version;

  if (verdict.effect === "allow") {
    return { pass: true, policyVersion: version, rule: verdict.rule };
  }
  if (verdict.effect === "deny") {
    const ids = { policyVersion: version, rule: verdict.rule };
    if (verdict.cause === "default") {
      return refused("deny", "default", "Portcullis denied this call: no rule allows it.", ids);
    }
    if (verdict.cause === "error") {
      return refused(
        "deny",
        "rule-error",
        `Portcullis denied this call: rule "${String(verdict.rule)}" could not be evaluated for it.`,
        ids,
      );
    }
    const why = verdict.message === null ? "." : `: ${verdict.message}`;
    return refused(
      "deny",
      "rule",
      `Portcullis denied this call (rule "${String(verdict.rule)}")${why}`,
      ids,
    );
  }
  const taken = await gate.rateLimit(verdict.bucket, verdict.limit);
  if (taken.allowed) {
    return { pass: true, policyVersion: version, rule: verdict.rule };
  }
  const seconds = Math.max(1, Math.ceil(taken.retryAfterMs / 1000));
  return refused(
    "rate_limited",
    "rate-limited",
    `Portcullis rate-limited this call (rule "${verdict.rule}"). Try again in ${String(seconds)} s.`,
    { policyVersion: version, rule: verdict.rule, retryAfterSeconds: seconds },
  );
}
