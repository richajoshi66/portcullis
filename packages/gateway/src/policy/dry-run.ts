/**
 * Dry-run a candidate policy against recorded traffic: the audit trail's call records.
 *
 * Each recorded call is decided again by the candidate, in order, and the result compared with
 * what the gateway decided at the time. Sessions are replayed: a session's labels are rebuilt
 * from the candidate's own `classify` taints of the calls it would have let through, so a
 * change to `classify` shows up in later decisions too.
 *
 * The audit trail keeps argument names and a digest, never argument values, and no roles. The
 * caller supplies roles. For a call that had arguments, the candidate sees an empty map that
 * notes any use: if deciding the call read `args` at all (`has(args.sql)` included), the call
 * is "undecidable" rather than guessed. Conditions that never reach `args`, because an earlier
 * part of an `&&` was false, decide as usual.
 *
 * A call that went through an approval request is compared as "held", whatever the person then
 * decided: that the policy asked for a person is the policy's decision; the answer was theirs.
 */
import type { CompiledPolicy } from "./compile.ts";
import { classify, evaluate, type CallFacts } from "./evaluate.ts";

export { compilePolicy } from "./compile.ts";

/** The recorded call, as the audit trail's `call` event keeps it. */
export interface RecordedCall {
  readonly id: string;
  readonly at: string;
  readonly principal: string;
  readonly upstream: string;
  readonly method: string;
  readonly target: string;
  readonly argKeys: readonly string[];
  readonly session: string | null;
  readonly decision: RecordedDecision;
  readonly rule: string | null;
}

export type RecordedDecision = "allow" | "deny" | "held" | "rate_limited";
/** `rate_limit`: the candidate would meter the call; buckets are not simulated. */
export type DryDecision = "allow" | "deny" | "held" | "rate_limit" | "undecidable";

export interface DryRunRow {
  readonly call: RecordedCall;
  readonly before: RecordedDecision;
  readonly after: DryDecision;
  readonly rule: string | null;
  /** Why the candidate could not decide: an entry or rule that needs argument values. */
  readonly because: string | null;
}

export interface DryRunReport {
  readonly calls: number;
  readonly changed: number;
  readonly undecidable: number;
  /** Recorded decision, then the candidate's, then how many calls. */
  readonly matrix: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Callers the roles map does not name; they were decided with no roles. */
  readonly withoutRoles: readonly string[];
  /** The first changed or undecidable calls, in order. */
  readonly examples: readonly DryRunRow[];
}

const NAMED = new Set(["tools/call", "resources/read", "prompts/get"]);
const DECIDED = new Set<string>(["allow", "deny", "held", "rate_limited"]);
const EXAMPLES = 20;

/** An empty argument map that notes whether a condition looked inside it. */
class WatchedArgs extends Map<string, unknown> {
  looked = false;
  override has(key: string): boolean {
    this.looked = true;
    return super.has(key);
  }
  override get(key: string): unknown {
    this.looked = true;
    return super.get(key);
  }
  override get size(): number {
    this.looked = true;
    return super.size;
  }
  override keys(): MapIterator<string> {
    this.looked = true;
    return super.keys();
  }
  override values(): MapIterator<unknown> {
    this.looked = true;
    return super.values();
  }
  override entries(): MapIterator<[string, unknown]> {
    this.looked = true;
    return super.entries();
  }
  override [Symbol.iterator](): MapIterator<[string, unknown]> {
    this.looked = true;
    return super[Symbol.iterator]();
  }
  override forEach(
    callback: (value: unknown, key: string, map: Map<string, unknown>) => void,
  ): void {
    this.looked = true;
    super.forEach(callback);
  }
}

/** `CallFacts.args` is a plain record; the evaluator also takes a map as it is. */
const asArgs = (map: Map<string, unknown>) => map as unknown as Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The calls the policy decided, from parsed audit events; everything else is skipped. */
export function recordedCalls(events: Iterable<unknown>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  for (const event of events) {
    if (!isObject(event) || event["type"] !== "call" || event["policyVersion"] === null) {
      continue;
    }
    const rpc = isObject(event["rpc"]) ? event["rpc"] : {};
    const method = rpc["method"];
    const decision = event["decision"];
    if (typeof method !== "string" || !NAMED.has(method) || typeof decision !== "string") {
      continue;
    }
    if (!DECIDED.has(decision) || typeof event["tool"] !== "string") {
      continue;
    }
    const asked = typeof event["approval"] === "string";
    calls.push({
      id: String(event["id"]),
      at: String(event["at"]),
      principal: String(event["principal"]),
      upstream: String(event["upstream"]),
      method,
      target: event["tool"],
      argKeys: Array.isArray(event["argKeys"]) ? event["argKeys"].map(String) : [],
      session: typeof event["session"] === "string" ? event["session"] : null,
      decision: asked ? "held" : (decision as RecordedDecision),
      rule: typeof event["rule"] === "string" ? event["rule"] : null,
    });
  }
  return calls;
}

export function dryRun(
  policy: CompiledPolicy,
  calls: readonly RecordedCall[],
  roles: Readonly<Record<string, readonly string[]>>,
): DryRunReport {
  const sessions = new Map<string, Set<string>>();
  const matrix: Record<string, Record<string, number>> = {};
  const examples: DryRunRow[] = [];
  const withoutRoles = new Set<string>();
  let changed = 0;
  let undecidable = 0;

  for (const call of calls) {
    const known = roles[call.principal];
    if (known === undefined) {
      withoutRoles.add(call.principal);
    }
    const key = `${call.principal}\n${call.session ?? ""}`;
    const labels = sessions.get(key) ?? new Set<string>();
    sessions.set(key, labels);
    const base = {
      principal: { subject: call.principal, roles: known ?? [] },
      upstream: call.upstream,
      method: call.method,
      target: call.target,
    };
    const toolName = call.method === "tools/call" ? call.target : "";
    const row = decide(policy, base, toolName, labels, call.argKeys.length > 0);
    if (row.after === "allow" || row.after === "rate_limit") {
      // The answer would have reached the agent, bringing the candidate's taints with it.
      row.taints.forEach((taint) => labels.add(taint));
    }
    const result: DryRunRow = {
      call,
      before: call.decision,
      after: row.after,
      rule: row.rule,
      because: row.because,
    };
    const byBefore = (matrix[call.decision] ??= {});
    byBefore[result.after] = (byBefore[result.after] ?? 0) + 1;
    const same = sameDecision(result.before, result.after);
    if (result.after === "undecidable") {
      undecidable += 1;
    } else if (!same) {
      changed += 1;
    }
    if (!same && examples.length < EXAMPLES) {
      examples.push(result);
    }
  }
  return {
    calls: calls.length,
    changed,
    undecidable,
    matrix,
    withoutRoles: [...withoutRoles].sort(),
    examples,
  };
}

interface Decided {
  readonly after: DryDecision;
  readonly rule: string | null;
  readonly because: string | null;
  readonly taints: readonly string[];
}

function decide(
  policy: CompiledPolicy,
  base: Omit<CallFacts, "tool" | "session" | "args">,
  toolName: string,
  sessionLabels: ReadonlySet<string>,
  hadArguments: boolean,
): Decided {
  // Without arguments the gateway saw an empty map too, so the answer is exact either way.
  const classifyArgs = new WatchedArgs();
  const classified = classify(policy, {
    ...base,
    args: asArgs(classifyArgs),
    tool: { name: toolName },
  });
  if (hadArguments && classifyArgs.looked) {
    return {
      after: "undecidable",
      rule: null,
      because: "a classify entry reads the arguments",
      taints: [],
    };
  }
  if (!classified.ok) {
    return { after: "deny", rule: null, because: null, taints: [] };
  }
  const ruleArgs = new WatchedArgs();
  const verdict = evaluate(policy, {
    ...base,
    args: asArgs(ruleArgs),
    tool: { name: toolName, labels: classified.labels },
    session: { labels: [...sessionLabels].sort() },
  });
  if (hadArguments && ruleArgs.looked) {
    const where = verdict.rule === null ? "the rules" : `the rules up to "${verdict.rule}"`;
    return {
      after: "undecidable",
      rule: verdict.rule,
      because: `${where} read the arguments`,
      taints: [],
    };
  }
  switch (verdict.effect) {
    case "allow":
      return { after: "allow", rule: verdict.rule, because: null, taints: classified.taints };
    case "require_approval":
      return { after: "held", rule: verdict.rule, because: null, taints: [] };
    case "rate_limit":
      return { after: "rate_limit", rule: verdict.rule, because: null, taints: classified.taints };
    case "deny":
      return { after: "deny", rule: verdict.rule, because: null, taints: [] };
  }
}

function sameDecision(before: RecordedDecision, after: DryDecision): boolean {
  return before === after || (before === "rate_limited" && after === "rate_limit");
}
