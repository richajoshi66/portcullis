/**
 * Deciding one named call (`tools/call`, `resources/read`, `prompts/get`), in order:
 *
 * 1. For a tool call, the tool must be in the catalog and not quarantined, and its arguments
 *    must match the input schema of its pinned definition. Failing any of these is a `reject`.
 * 2. A policy must be in force; without one, every call is denied.
 * 3. The policy's `classify` entries label the call, and the session's labels are read.
 * 4. The policy's rules decide. A `rate_limit` verdict takes a token from its bucket; a
 *    `require_approval` verdict uses a standing approval or asks a person (`approval.ts`).
 *
 * A call that passes carries its taints: the data plane adds them to the session once the
 * upstream answers, before the answer reaches the agent.
 *
 * Everything here fails closed: no policy, a policy that does not compile, a condition or a
 * classify entry that errors, session labels that cannot be read, and a tool the gateway has
 * never seen are all refusals.
 */
import type { Principal } from "../auth/token.ts";
import { checkArguments } from "../inspect/schema.ts";
import { classify, evaluate, type CallFacts } from "../policy/evaluate.ts";
import type { RateLimiter } from "../ports/rate-limit.ts";
import type { Sessions } from "../ports/sessions.ts";
import type { NamedCall } from "../protocol/mcp.ts";
import { readTool } from "../protocol/tools.ts";
import { seekApproval, type ApprovalGate } from "./approval.ts";
import type { CatalogView } from "./catalog.ts";
import type { PolicySource } from "./policy-source.ts";

export interface Gate extends ApprovalGate {
  readonly policies: PolicySource;
  readonly catalog: CatalogView;
  readonly rateLimit: RateLimiter;
  readonly sessions: Sessions;
  readonly sessionIdleMs: number;
}

/** What the gateway knew of the call's labels when it decided. */
export interface Labelled {
  /** The call's labels, from `classify`. */
  readonly labels: readonly string[];
  /** The session's labels when the call was decided. */
  readonly sessionLabels: readonly string[];
}

export interface Passed extends Labelled {
  readonly pass: true;
  readonly policyVersion: number;
  readonly rule: string | null;
  /** Labels to add to the session once the upstream answers. */
  readonly taints: readonly string[];
  /** The approval this call used, when a person approved it. */
  readonly approval: string | null;
}

export interface Refused extends Labelled {
  readonly pass: false;
  readonly decision: "deny" | "rate_limited" | "reject" | "held";
  /** For the audit record: short and free of argument values. */
  readonly reason: string;
  readonly policyVersion: number | null;
  readonly rule: string | null;
  /** For the caller: what happened and what to do about it. */
  readonly message: string;
  readonly retryAfterSeconds: number | null;
  /** The approval request that holds or refused the call. */
  readonly approval: string | null;
}

function refused(
  decision: Refused["decision"],
  reason: string,
  message: string,
  extra: Partial<
    Pick<
      Refused,
      "policyVersion" | "rule" | "retryAfterSeconds" | "labels" | "sessionLabels" | "approval"
    >
  > = {},
): Refused {
  return {
    pass: false,
    decision,
    reason,
    message,
    policyVersion: extra.policyVersion ?? null,
    rule: extra.rule ?? null,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
    labels: extra.labels ?? [],
    sessionLabels: extra.sessionLabels ?? [],
    approval: extra.approval ?? null,
  };
}

/** A time for a model to read: hours and minutes, UTC. */
function clockTime(iso: string): string {
  return `${iso.slice(11, 16)} UTC`;
}

export async function decide(
  gate: Gate,
  principal: Principal,
  upstream: string,
  call: NamedCall,
  session: { readonly key: string; readonly id: string | null },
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
  const version = policy.version;
  const about = {
    principal: { subject: principal.subject, roles: principal.roles },
    upstream,
    method: call.method,
    target: call.target,
    args: call.arguments,
  };
  const toolName = isTool ? call.target : "";
  const classified = classify(policy, { ...about, tool: { name: toolName } });
  if (!classified.ok) {
    return refused(
      "deny",
      "classify-error",
      `Portcullis denied this call: classify entry "${classified.entry}" could not be evaluated for it.`,
      { policyVersion: version, rule: classified.entry },
    );
  }
  const { labels, taints } = classified;
  let sessionLabels: readonly string[];
  try {
    sessionLabels = await gate.sessions.labels(session.key, gate.sessionIdleMs);
  } catch {
    return refused(
      "deny",
      "session-unavailable",
      "Portcullis denied this call: the session's labels could not be read. Try again shortly.",
      { policyVersion: version, labels },
    );
  }
  const facts: CallFacts = {
    ...about,
    tool: { name: toolName, labels },
    session: { labels: sessionLabels },
  };
  const verdict = evaluate(policy, facts);
  const seen = { labels, sessionLabels };

  if (verdict.effect === "allow") {
    return {
      pass: true,
      policyVersion: version,
      rule: verdict.rule,
      taints,
      approval: null,
      ...seen,
    };
  }
  if (verdict.effect === "require_approval") {
    const outcome = await seekApproval(gate, {
      rule: verdict.rule,
      timeoutMs: verdict.timeoutMs,
      message: verdict.message,
      policyVersion: version,
      principal: principal.subject,
      session: session.id,
      sessionKey: session.key,
      upstream,
      call,
      ...seen,
    });
    const ids = { policyVersion: version, rule: verdict.rule, ...seen };
    if (outcome.kind === "granted") {
      return { pass: true, ...ids, taints, approval: outcome.approval };
    }
    const { record } = outcome;
    if (outcome.kind === "denied") {
      const note = record.note === null ? "." : `: ${record.note}`;
      return refused(
        "deny",
        "approval-denied",
        `Portcullis refused this call: a person declined approval request ${record.id}${note}`,
        { ...ids, approval: record.id },
      );
    }
    // The rule's own message may end a sentence; this one continues after it.
    const why = verdict.message === null ? "" : `: ${verdict.message.replace(/[.\s]+$/, "")}`;
    return refused(
      "held",
      "approval-pending",
      `Portcullis is holding this call for a person to approve (rule "${verdict.rule}")${why}. Approval request ${record.id} is open until ${clockTime(record.expiresAt)}. Once it is approved, make exactly the same call again in this session; it will go through once.`,
      { ...ids, approval: record.id },
    );
  }
  if (verdict.effect === "deny") {
    const ids = { policyVersion: version, rule: verdict.rule, ...seen };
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
    return {
      pass: true,
      policyVersion: version,
      rule: verdict.rule,
      taints,
      approval: null,
      ...seen,
    };
  }
  const seconds = Math.max(1, Math.ceil(taken.retryAfterMs / 1000));
  return refused(
    "rate_limited",
    "rate-limited",
    `Portcullis rate-limited this call (rule "${verdict.rule}"). Try again in ${String(seconds)} s.`,
    { policyVersion: version, rule: verdict.rule, retryAfterSeconds: seconds, ...seen },
  );
}
