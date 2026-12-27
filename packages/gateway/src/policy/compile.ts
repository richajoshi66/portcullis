/**
 * Compiling a policy: every CEL condition is parsed, checked and planned once per policy
 * version, so evaluating a call is only running the plans.
 *
 * The CEL implementation has no type checker, so a typo such as `principle.roles` would
 * otherwise surface only at run time, as an error on every call. Two static checks catch the
 * common mistakes when a policy is saved instead: every free variable must be one the gateway
 * binds, and every function must exist.
 */
import { celEnv, parse, plan, type CelResult } from "@bufbuild/cel";
import { strings } from "@bufbuild/cel/ext";

import { readPolicy, type Effect, type Limit, type PolicyIssue, type Read } from "./document.ts";

/** The names a rule's condition can use. `docs/POLICY.md` describes each. */
export const VARIABLES = [
  "principal",
  "upstream",
  "method",
  "target",
  "tool",
  "args",
  "session",
] as const;

/**
 * The names a classify condition can use. Not `session`: what a call is must not depend on what
 * came before it. `tool` has only its name here, since labels are what classify decides.
 */
export const CLASSIFY_VARIABLES = VARIABLES.filter((name) => name !== "session");

/** Operators the planner implements itself rather than through the function registry. */
const PLANNER_OPERATORS = new Set(["_&&_", "_||_", "_?_:_", "_[_]", "@not_strictly_false"]);

const ENV = celEnv({ funcs: strings });

export type Program = (bindings: Readonly<Record<string, unknown>>) => CelResult;

export interface CompiledRule {
  readonly id: string;
  readonly effect: Effect;
  readonly message: string | null;
  readonly limit: Limit | null;
  readonly timeoutMs: number | null;
  readonly when: Program;
  readonly key: Program | null;
}

export interface CompiledClassify {
  readonly id: string;
  readonly labels: readonly string[];
  readonly taints: readonly string[];
  readonly when: Program;
}

export interface CompiledPolicy {
  readonly version: number;
  readonly default: "allow" | "deny";
  readonly rules: readonly CompiledRule[];
  readonly classify: readonly CompiledClassify[];
}

/** The parts of a parsed CEL expression the checks walk. */
interface Node {
  readonly exprKind:
    | { readonly case: "identExpr"; readonly value: { readonly name: string } }
    | { readonly case: "selectExpr"; readonly value: { readonly operand?: Node } }
    | {
        readonly case: "callExpr";
        readonly value: {
          readonly function: string;
          readonly target?: Node;
          readonly args: Node[];
        };
      }
    | { readonly case: "listExpr"; readonly value: { readonly elements: Node[] } }
    | {
        readonly case: "structExpr";
        readonly value: {
          readonly messageName: string;
          readonly entries: {
            readonly keyKind: { readonly value?: unknown };
            readonly value?: Node;
          }[];
        };
      }
    | {
        readonly case: "comprehensionExpr";
        readonly value: {
          readonly iterVar: string;
          readonly iterVar2?: string;
          readonly accuVar: string;
          readonly iterRange?: Node;
          readonly accuInit?: Node;
          readonly loopCondition?: Node;
          readonly loopStep?: Node;
          readonly result?: Node;
        };
      }
    | { readonly case: "constExpr" | undefined; readonly value?: unknown };
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "exprKind" in value;
}

/** Every problem in one expression: unknown variables, unknown functions, message literals. */
function checkExpression(root: Node, known: ReadonlySet<string>): string[] {
  const problems = new Set<string>();
  const visit = (node: Node | undefined, bound: ReadonlySet<string>): void => {
    if (node === undefined) {
      return;
    }
    const kind = node.exprKind;
    switch (kind.case) {
      case "identExpr":
        if (!bound.has(kind.value.name) && !known.has(kind.value.name)) {
          problems.add(`unknown variable "${kind.value.name}"`);
        }
        return;
      case "selectExpr":
        visit(kind.value.operand, bound);
        return;
      case "callExpr":
        if (
          !PLANNER_OPERATORS.has(kind.value.function) &&
          ENV.funcs.find(kind.value.function) === undefined
        ) {
          problems.add(`unknown function "${kind.value.function}"`);
        }
        visit(kind.value.target, bound);
        for (const arg of kind.value.args) {
          visit(arg, bound);
        }
        return;
      case "listExpr":
        for (const element of kind.value.elements) {
          visit(element, bound);
        }
        return;
      case "structExpr":
        if (kind.value.messageName !== "") {
          problems.add(`message literals are not supported ("${kind.value.messageName}")`);
        }
        for (const entry of kind.value.entries) {
          visit(isNode(entry.keyKind.value) ? entry.keyKind.value : undefined, bound);
          visit(entry.value, bound);
        }
        return;
      case "comprehensionExpr": {
        const value = kind.value;
        const inner = new Set(bound);
        inner.add(value.iterVar);
        if (value.iterVar2 !== undefined && value.iterVar2 !== "") {
          inner.add(value.iterVar2);
        }
        inner.add(value.accuVar);
        visit(value.iterRange, bound);
        visit(value.accuInit, bound);
        visit(value.loopCondition, inner);
        visit(value.loopStep, inner);
        visit(value.result, inner);
        return;
      }
      default:
        return;
    }
  };
  visit(root, new Set());
  return [...problems];
}

const RULE_NAMES: ReadonlySet<string> = new Set(VARIABLES);
const CLASSIFY_NAMES: ReadonlySet<string> = new Set(CLASSIFY_VARIABLES);

function compileExpression(
  source: string,
  path: string,
  issues: PolicyIssue[],
  known: ReadonlySet<string> = RULE_NAMES,
): Program | null {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(source);
  } catch (error) {
    issues.push({
      path,
      message: `CEL: ${error instanceof Error ? error.message : "parse error"}`,
    });
    return null;
  }
  const problems = checkExpression(parsed.expr as unknown as Node, known);
  if (problems.length > 0) {
    issues.push(...problems.map((message) => ({ path, message })));
    return null;
  }
  return plan(ENV, parsed) as Program;
}

/** Read, check and plan a policy's text, as the version it will be stored under. */
export function compilePolicy(text: string, version: number): Read<CompiledPolicy> {
  const read = readPolicy(text);
  if (!read.ok) {
    return read;
  }
  const issues: PolicyIssue[] = [];
  const rules: CompiledRule[] = [];
  read.value.rules.forEach((rule, index) => {
    const base = `/rules/${String(index)}`;
    const when = compileExpression(rule.when, `${base}/when`, issues);
    const key = rule.key === null ? null : compileExpression(rule.key, `${base}/key`, issues);
    if (when !== null && (rule.key === null || key !== null)) {
      rules.push({
        id: rule.id,
        effect: rule.then,
        message: rule.message,
        limit: rule.limit,
        timeoutMs: rule.timeoutMs,
        when,
        key,
      });
    }
  });
  const classify: CompiledClassify[] = [];
  read.value.classify.forEach((entry, index) => {
    const when = compileExpression(
      entry.when,
      `/classify/${String(index)}/when`,
      issues,
      CLASSIFY_NAMES,
    );
    if (when !== null) {
      classify.push({ id: entry.id, labels: entry.labels, taints: entry.taints, when });
    }
  });
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, value: { version, default: read.value.default, rules, classify } };
}
