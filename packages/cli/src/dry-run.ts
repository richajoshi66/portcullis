/**
 * `portcullis policy dry-run`: decide recorded traffic again with a candidate policy, on your
 * own machine, with the gateway's own compiler and evaluator, and report what would change.
 */
import type { AuditRecord } from "@portcullis/gateway/audit-chain";
import {
  compilePolicy,
  dryRun,
  recordedCalls,
  type DryRunReport,
} from "@portcullis/gateway/policy-dry-run";

import { SourceError } from "./verify-audit.ts";

export type Roles = Readonly<Record<string, readonly string[]>>;

export function parseRoles(text: string): Roles {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SourceError("the roles file is not JSON");
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.values(value).every(
      (roles) => Array.isArray(roles) && roles.every((role) => typeof role === "string"),
    )
  ) {
    throw new SourceError(
      'the roles file must map each caller to its roles: {"agent-1": ["agent"]}',
    );
  }
  return value as Roles;
}

export type DryRunOutcome =
  | { readonly ok: true; readonly report: DryRunReport }
  | { readonly ok: false; readonly problems: readonly string[] };

export async function policyDryRun(
  policyText: string,
  records: Iterable<AuditRecord> | AsyncIterable<AuditRecord>,
  roles: Roles,
): Promise<DryRunOutcome> {
  const compiled = compilePolicy(policyText, 0);
  if (!compiled.ok) {
    return {
      ok: false,
      problems: compiled.issues.map((issue) => `${issue.path}: ${issue.message}`),
    };
  }
  const events: unknown[] = [];
  for await (const record of records) {
    try {
      events.push(JSON.parse(record.payload));
    } catch {
      throw new SourceError(`record ${String(record.seq)} has a payload that is not JSON`);
    }
  }
  return { ok: true, report: dryRun(compiled.value, recordedCalls(events), roles) };
}
