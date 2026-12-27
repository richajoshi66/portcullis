/**
 * Deciding a call a `require_approval` rule matched.
 *
 * MCP clients give up on a request after a while (the official SDK after 60 s), so the gateway
 * cannot hold a call open for a person who may take ten minutes. It waits briefly instead
 * (`APPROVAL_WAIT_SECONDS`), then answers with a refusal the model can read: the call is held,
 * and the same call, made again in the same session once approved, goes through. Approving
 * grants exactly that call once; denying refuses it while the decision stands.
 */
import { canonicalJson, sha256Hex } from "../audit/chain.ts";
import type { ApprovalRecord, Approvals } from "../ports/approvals.ts";
import type { NamedCall } from "../protocol/mcp.ts";

export interface ApprovalGate {
  readonly approvals: Approvals;
  /** How long a held call waits for a decision before it is answered; 0 answers at once. */
  readonly approvalWaitMs: number;
  /** How often a waiting call checks for a decision. */
  readonly approvalPollMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly clock: () => number;
  readonly newId: () => string;
}

export interface Held {
  readonly rule: string;
  readonly timeoutMs: number;
  readonly message: string | null;
  readonly policyVersion: number;
  readonly principal: string;
  readonly session: string | null;
  readonly sessionKey: string;
  readonly upstream: string;
  readonly call: NamedCall;
  readonly labels: readonly string[];
  readonly sessionLabels: readonly string[];
}

export type ApprovalOutcome =
  | { readonly kind: "granted"; readonly approval: string }
  | { readonly kind: "denied"; readonly record: ApprovalRecord }
  | { readonly kind: "held"; readonly record: ApprovalRecord };

/** One call in one session: the same tool or resource with the same arguments. */
export function fingerprint(
  sessionKey: string,
  upstream: string,
  call: NamedCall,
): Promise<string> {
  return sha256Hex(
    canonicalJson({
      session: sessionKey,
      upstream,
      method: call.method,
      target: call.target,
      arguments: call.arguments,
    }),
  );
}

export async function seekApproval(gate: ApprovalGate, held: Held): Promise<ApprovalOutcome> {
  const at = () => new Date(gate.clock()).toISOString();
  const print = await fingerprint(held.sessionKey, held.upstream, held.call);
  const granted = await gate.approvals.consume(print, at());
  if (granted !== null) {
    return { kind: "granted", approval: granted };
  }
  const denial = await gate.approvals.denied(print, at());
  if (denial !== null) {
    return { kind: "denied", record: denial };
  }
  let record = await gate.approvals.hold({
    id: `ap_${gate.newId()}`,
    fingerprint: print,
    principal: held.principal,
    session: held.session,
    upstream: held.upstream,
    method: held.call.method,
    target: held.call.target,
    argKeys: Object.keys(held.call.arguments).sort(),
    arguments: held.call.arguments,
    rule: held.rule,
    reason: held.message,
    policyVersion: held.policyVersion,
    labels: held.labels,
    sessionLabels: held.sessionLabels,
    timeoutMs: held.timeoutMs,
    createdAt: at(),
  });
  const deadline = Math.min(gate.clock() + gate.approvalWaitMs, Date.parse(record.expiresAt));
  while (gate.clock() < deadline) {
    await gate.sleep(Math.min(gate.approvalPollMs, deadline - gate.clock()));
    const latest = await gate.approvals.get(record.id);
    if (latest === null) {
      break;
    }
    record = latest;
    if (latest.status === "approved") {
      const approval = await gate.approvals.consume(print, at());
      if (approval !== null) {
        return { kind: "granted", approval };
      }
      // Another call with the same fingerprint used the grant first: this one is held again.
      break;
    }
    if (latest.status === "denied") {
      return { kind: "denied", record: latest };
    }
    if (latest.status !== "pending") {
      break;
    }
  }
  return { kind: "held", record };
}
