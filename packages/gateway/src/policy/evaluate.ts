/**
 * Evaluating a compiled policy against one call. Rules run in order and the first whose
 * condition is true decides; if none matches, the policy's default decides.
 *
 * Fail closed: a condition that errors (a missing field, a wrong type) or yields something
 * other than a boolean denies the call, whatever the rule would have decided. CEL's `&&` and
 * `||` absorb errors when the other side settles the answer, so
 * `tool.name == "db.query" && args.sql.matches(...)` never errors for other tools.
 */
import { isCelError } from "@bufbuild/cel";

import type { CompiledPolicy, Program } from "./compile.ts";
import { DEFAULT_APPROVAL_TIMEOUT_MS, type Limit } from "./document.ts";

/** What a condition can see about a call. */
export interface CallFacts {
  readonly principal: { readonly subject: string; readonly roles: readonly string[] };
  readonly upstream: string;
  /** The JSON-RPC method, such as `tools/call`. */
  readonly method: string;
  /** What the method acts on: the tool name, the resource URI or the prompt name. */
  readonly target: string;
  /**
   * The tool, for `tools/call`; an empty name otherwise. `labels` are the call's labels from
   * `classify`, for every named call, tool or not.
   */
  readonly tool: { readonly name: string; readonly labels: readonly string[] };
  /** The tool's or prompt's arguments; empty for other methods. */
  readonly args: Readonly<Record<string, unknown>>;
  /** The labels the caller's session has gathered from earlier answers. */
  readonly session: { readonly labels: readonly string[] };
}

/** What `classify` says about a call, or the entry that could not be evaluated. */
export type Classification =
  | { readonly ok: true; readonly labels: readonly string[]; readonly taints: readonly string[] }
  | { readonly ok: false; readonly entry: string };

export type Verdict =
  | { readonly effect: "allow"; readonly rule: string | null }
  | {
      readonly effect: "deny";
      readonly rule: string | null;
      /** A rule decided, nothing matched and the default is deny, or a rule could not be evaluated. */
      readonly cause: "rule" | "default" | "error";
      readonly message: string | null;
    }
  | {
      readonly effect: "require_approval";
      readonly rule: string;
      readonly timeoutMs: number;
      readonly message: string | null;
    }
  | {
      readonly effect: "rate_limit";
      readonly rule: string;
      /** Names the counter: the rule id and the rule's key for this call. */
      readonly bucket: string;
      readonly limit: Limit;
    };

/** JSON into the values CEL accepts: objects become maps, everything else stays. */
export function toCel(value: unknown): unknown {
  if (value instanceof Map) {
    return value; // already in CEL's shape (the dry run passes one that notes its use)
  }
  if (Array.isArray(value)) {
    return value.map(toCel);
  }
  if (value !== null && typeof value === "object") {
    return new Map(Object.entries(value).map(([key, inner]) => [key, toCel(inner)]));
  }
  return value;
}

export function bindings(facts: CallFacts): Readonly<Record<string, unknown>> {
  return {
    principal: toCel(facts.principal),
    upstream: facts.upstream,
    method: facts.method,
    target: facts.target,
    tool: toCel(facts.tool),
    args: toCel(facts.args),
    session: toCel(facts.session),
  };
}

/** Stands for any evaluation error, so no error value can be mistaken for a decision. */
const FAILED = Symbol("failed");

function run(program: Program, context: Readonly<Record<string, unknown>>): unknown {
  try {
    const result = program(context);
    return isCelError(result) ? FAILED : result;
  } catch {
    // The library reports errors as values; a throw would be a bug in it. Treat it the same.
    return FAILED;
  }
}

/**
 * Label a call. Every entry whose condition is true contributes its labels and taints. An entry
 * that errors fails the whole classification: a call whose labels are unknown is denied, since
 * a missing label could be the one a deny rule looks for.
 */
export function classify(
  policy: CompiledPolicy,
  facts: Omit<CallFacts, "tool" | "session"> & { readonly tool: { readonly name: string } },
): Classification {
  const context = {
    principal: toCel(facts.principal),
    upstream: facts.upstream,
    method: facts.method,
    target: facts.target,
    tool: toCel({ name: facts.tool.name }),
    args: toCel(facts.args),
  };
  const labels = new Set<string>();
  const taints = new Set<string>();
  for (const entry of policy.classify) {
    const matched = run(entry.when, context);
    if (matched === FAILED || typeof matched !== "boolean") {
      return { ok: false, entry: entry.id };
    }
    if (matched) {
      entry.labels.forEach((label) => labels.add(label));
      entry.taints.forEach((label) => taints.add(label));
    }
  }
  return { ok: true, labels: [...labels].sort(), taints: [...taints].sort() };
}

export function evaluate(policy: CompiledPolicy, facts: CallFacts): Verdict {
  const context = bindings(facts);
  for (const rule of policy.rules) {
    const matched = run(rule.when, context);
    if (matched === FAILED || typeof matched !== "boolean") {
      return { effect: "deny", rule: rule.id, cause: "error", message: null };
    }
    if (!matched) {
      continue;
    }
    if (rule.effect === "allow") {
      return { effect: "allow", rule: rule.id };
    }
    if (rule.effect === "deny") {
      return { effect: "deny", rule: rule.id, cause: "rule", message: rule.message };
    }
    if (rule.effect === "require_approval") {
      return {
        effect: "require_approval",
        rule: rule.id,
        timeoutMs: rule.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
        message: rule.message,
      };
    }
    const key = rule.key === null ? facts.principal.subject : run(rule.key, context);
    if (typeof key !== "string" || rule.limit === null) {
      return { effect: "deny", rule: rule.id, cause: "error", message: null };
    }
    return { effect: "rate_limit", rule: rule.id, bucket: `${rule.id}\n${key}`, limit: rule.limit };
  }
  return policy.default === "allow"
    ? { effect: "allow", rule: null }
    : { effect: "deny", rule: null, cause: "default", message: null };
}
