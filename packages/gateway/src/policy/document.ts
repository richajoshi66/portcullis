/**
 * Reading a policy: YAML text in, a structurally valid document out, or every problem found.
 *
 * ```yaml
 * default: deny
 * rules:
 *   - id: block-destructive-sql
 *     when: tool.name == "db.query" && args.sql.matches("(?i)\\b(drop|truncate|alter)\\b")
 *     then: deny
 *     message: Destructive SQL is not allowed.
 *   - id: search-budget
 *     when: tool.name == "notes.search"
 *     then: rate_limit
 *     limit: { requests: 30, per: 1m }
 *     key: principal.subject
 *   - id: exfiltration-needs-a-human
 *     when: >
 *       "external_send" in tool.labels &&
 *       "untrusted_content" in session.labels && "sensitive_read" in session.labels
 *     then: deny
 * classify:
 *   - id: web-is-untrusted
 *     when: upstream == "web"
 *     taints: [untrusted_content]
 *   - id: mail-sends-out
 *     when: tool.name == "mail.send"
 *     labels: [external_send]
 * ```
 *
 * The conditions are compiled separately (`compile.ts`); this module checks only the shape.
 */
import { Validator, type Schema } from "@cfworker/json-schema";
import { parseDocument } from "yaml";

export type Effect = "allow" | "deny" | "rate_limit" | "require_approval";

export interface Limit {
  readonly requests: number;
  readonly periodMs: number;
}

export interface RuleSource {
  readonly id: string;
  readonly description: string | null;
  readonly when: string;
  readonly then: Effect;
  readonly message: string | null;
  readonly limit: Limit | null;
  /** CEL for the rate-limit bucket's key; the caller's subject when absent. */
  readonly key: string | null;
  /** For `require_approval`: how long a request waits for a person, and how long a decision stands. */
  readonly timeoutMs: number | null;
}

/**
 * Labels for calls. Every matching entry applies (unlike rules, where the first match decides):
 * `labels` describe the call, seen by rules as `tool.labels`; `taints` are added to the
 * session's labels once the upstream has answered, seen by rules as `session.labels`.
 */
export interface ClassifySource {
  readonly id: string;
  readonly description: string | null;
  readonly when: string;
  readonly labels: readonly string[];
  readonly taints: readonly string[];
}

export interface PolicyDocument {
  readonly default: "allow" | "deny";
  readonly rules: readonly RuleSource[];
  readonly classify: readonly ClassifySource[];
}

export interface PolicyIssue {
  /** Where in the document: a JSON Pointer such as `/rules/2/when`, or `""` for the whole. */
  readonly path: string;
  readonly message: string;
}

export type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly PolicyIssue[] };

export const MAX_POLICY_BYTES = 64 * 1024;
const MAX_ISSUES = 20;
const UNITS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000 };
const MAX_PERIOD_MS = 24 * 3_600_000;

const SCHEMA: Schema = {
  type: "object",
  additionalProperties: false,
  required: ["default", "rules"],
  properties: {
    default: { enum: ["allow", "deny"] },
    rules: { type: "array", maxItems: 200, items: { $ref: "#/$defs/rule" } },
    classify: { type: "array", maxItems: 200, items: { $ref: "#/$defs/classify" } },
  },
  $defs: {
    label: { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" },
    labels: { type: "array", maxItems: 16, uniqueItems: true, items: { $ref: "#/$defs/label" } },
    classify: {
      type: "object",
      additionalProperties: false,
      required: ["id", "when"],
      anyOf: [{ required: ["labels"] }, { required: ["taints"] }],
      properties: {
        id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
        description: { type: "string", maxLength: 500 },
        when: { type: "string", minLength: 1, maxLength: 2000 },
        labels: { $ref: "#/$defs/labels" },
        taints: { $ref: "#/$defs/labels" },
      },
    },
    rule: {
      type: "object",
      additionalProperties: false,
      required: ["id", "when", "then"],
      properties: {
        id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
        description: { type: "string", maxLength: 500 },
        when: { type: "string", minLength: 1, maxLength: 2000 },
        then: { enum: ["allow", "deny", "rate_limit", "require_approval"] },
        message: { type: "string", maxLength: 500 },
        limit: {
          type: "object",
          additionalProperties: false,
          required: ["requests", "per"],
          properties: {
            requests: { type: "integer", minimum: 1, maximum: 100000 },
            per: { type: "string", pattern: "^[1-9][0-9]{0,4}[smh]$" },
          },
        },
        key: { type: "string", minLength: 1, maxLength: 500 },
        timeout: { type: "string", pattern: "^[1-9][0-9]{0,4}[smh]$" },
      },
      allOf: [
        {
          if: { properties: { then: { const: "rate_limit" } } },
          then: { required: ["limit"] },
          else: { not: { anyOf: [{ required: ["limit"] }, { required: ["key"] }] } },
        },
        {
          if: { properties: { then: { const: "require_approval" } } },
          then: true,
          else: { not: { required: ["timeout"] } },
        },
      ],
    },
  },
};

const validator = new Validator(SCHEMA, "2020-12", false);

/** Errors from keywords that only wrap other errors say nothing new. */
const WRAPPERS = new Set(["properties", "items", "$ref", "allOf", "if", "then", "else"]);

const LIMIT_MESSAGE = "limit and key belong only to rules whose decision is rate_limit";
const TIMEOUT_MESSAGE = "timeout belongs only to rules whose decision is require_approval";
/** How long an approval request waits when its rule names no timeout. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;

function schemaIssues(value: unknown): PolicyIssue[] {
  const result = validator.validate(value);
  const issues: PolicyIssue[] = [];
  for (const error of result.errors) {
    if (WRAPPERS.has(error.keyword)) {
      continue;
    }
    const path = error.instanceLocation.replace(/^#/, "");
    // The only anyOf is a classify entry's "labels or taints"; one message says it.
    if (error.keyword === "required" && error.keywordLocation.includes("/anyOf/")) {
      continue;
    }
    const message =
      error.keyword === "not" && error.keywordLocation.endsWith("/allOf/0/else/not")
        ? LIMIT_MESSAGE
        : error.keyword === "not" && error.keywordLocation.endsWith("/allOf/1/else/not")
          ? TIMEOUT_MESSAGE
          : error.keyword === "anyOf"
            ? "an entry needs labels, taints or both"
            : error.error;
    if (!issues.some((issue) => issue.path === path && issue.message === message)) {
      issues.push({ path, message });
    }
  }
  return issues;
}

function periodMs(per: string): number {
  const unit = UNITS[per.slice(-1)] ?? 0;
  return Number(per.slice(0, -1)) * unit;
}

interface RawRule {
  id: string;
  description?: string;
  when: string;
  then: Effect;
  message?: string;
  limit?: { requests: number; per: string };
  key?: string;
  timeout?: string;
}

interface RawClassify {
  id: string;
  description?: string;
  when: string;
  labels?: string[];
  taints?: string[];
}

/** Parse and check a policy's text. Never throws on bad input: every problem is an issue. */
export function readPolicy(text: string): Read<PolicyDocument> {
  if (new TextEncoder().encode(text).byteLength > MAX_POLICY_BYTES) {
    return {
      ok: false,
      issues: [{ path: "", message: `a policy is at most ${String(MAX_POLICY_BYTES)} bytes` }],
    };
  }
  const document = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  if (document.errors.length > 0) {
    return {
      ok: false,
      issues: document.errors.slice(0, MAX_ISSUES).map((error) => ({
        path: "",
        message: `YAML: ${error.message}`,
      })),
    };
  }
  let value: unknown;
  try {
    // No aliases at all: they are how a small YAML file expands into a huge one.
    value = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return {
      ok: false,
      issues: [
        { path: "", message: `YAML: ${error instanceof Error ? error.message : "invalid"}` },
      ],
    };
  }
  const issues = schemaIssues(value);
  if (issues.length > 0) {
    return { ok: false, issues: issues.slice(0, MAX_ISSUES) };
  }
  const raw = value as { default: "allow" | "deny"; rules: RawRule[]; classify?: RawClassify[] };
  const seen = new Set<string>();
  const rules: RuleSource[] = [];
  raw.rules.forEach((rule, index) => {
    if (seen.has(rule.id)) {
      issues.push({
        path: `/rules/${String(index)}/id`,
        message: `duplicate rule id "${rule.id}"`,
      });
    }
    seen.add(rule.id);
    let limit: Limit | null = null;
    if (rule.limit !== undefined) {
      limit = { requests: rule.limit.requests, periodMs: periodMs(rule.limit.per) };
      if (limit.periodMs > MAX_PERIOD_MS) {
        issues.push({
          path: `/rules/${String(index)}/limit/per`,
          message: "a rate-limit period is at most 24h",
        });
      }
    }
    let timeoutMs: number | null = null;
    if (rule.timeout !== undefined) {
      timeoutMs = periodMs(rule.timeout);
      if (timeoutMs > MAX_PERIOD_MS) {
        issues.push({
          path: `/rules/${String(index)}/timeout`,
          message: "an approval timeout is at most 24h",
        });
      }
    }
    rules.push({
      id: rule.id,
      description: rule.description ?? null,
      when: rule.when,
      then: rule.then,
      message: rule.message ?? null,
      limit,
      key: rule.key ?? null,
      timeoutMs:
        rule.then === "require_approval" ? (timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS) : null,
    });
  });
  const classified = new Set<string>();
  const classify: ClassifySource[] = (raw.classify ?? []).map((entry, index) => {
    if (classified.has(entry.id)) {
      issues.push({
        path: `/classify/${String(index)}/id`,
        message: `duplicate classify id "${entry.id}"`,
      });
    }
    classified.add(entry.id);
    return {
      id: entry.id,
      description: entry.description ?? null,
      when: entry.when,
      labels: entry.labels ?? [],
      taints: entry.taints ?? [],
    };
  });
  if (issues.length > 0) {
    return { ok: false, issues: issues.slice(0, MAX_ISSUES) };
  }
  return { ok: true, value: { default: raw.default, rules, classify } };
}
