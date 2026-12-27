# 5. Policies in CEL, first match wins, every error denies

Date: 2026-12-27. Status: accepted.

## Context

The gateway needs a policy language that security engineers can read, that cannot run arbitrary code, and that can be evaluated in microseconds inside a Worker's 10 ms CPU budget. Its semantics must be predictable when a rule meets a call it was not written for.

## Options considered

1. **JavaScript or TypeScript rules.** Maximal power, and a policy file becomes code to review and sandbox. Workers forbid `eval`, so it would also need a build step per policy change.
2. **OPA and Rego.** The standard in infrastructure policy, and its WebAssembly build adds megabytes and a second language to learn; it is built for decisions over large documents, not one call.
3. **A home-grown expression language.** Fits exactly, and is a parser and an interpreter to defend.
4. **CEL through a JavaScript implementation.** Non-Turing-complete, side-effect free, familiar from Kubernetes and Cloud IAM, with RE2 regular expressions (linear time, no catastrophic backtracking). `@bufbuild/cel` is Apache-2.0, pure TypeScript including its RE2 engine, and measured once on a laptop (not in CI) at about 14 µs per evaluation.

## Decision

Option 4, with these semantics:

- **First match wins.** Rules run in order; the first true condition decides; otherwise the document's `default`. Ordered rules read like a firewall, and the deciding rule is always one identifiable line, which the audit record names.
- **Every evaluation error denies.** A missing field, a type mismatch, a non-boolean result or a rate-limit key that is not a string. The alternative, treating an error as "no match", lets an attacker skip a deny rule by omitting the field it reads. CEL's error-absorbing `&&` and `||` keep this from biting rules that guard on the tool first.
- **No policy, no calls.** A deployment with no stored policy denies every named call.
- **Policy decides only named calls** (`tools/call`, `resources/read`, `prompts/get`). Listing, `initialize`, `ping` and notifications change nothing and agents cannot work without them.
- **Checked when saved.** The library has no type checker, so the compiler walks each expression and refuses unknown variables, unknown functions and protobuf message literals. A typo fails the save with the rule's path instead of denying every call at run time.

`policy/` is pure (rule 4 in AGENTS.md): it reads no clock, storage or network, so a decision can be replayed exactly, which the dry run in milestone 5 depends on.

## Consequences

- Policies are versioned in D1 and cached per isolate for `CACHE_SECONDS` (15 by default). A change is immediate where it was made and reaches every isolate within that window. A shorter window costs a D1 read per isolate per window.
- A stored policy that stops compiling (after a library upgrade, say) denies every call and logs an error rather than falling back to an older version.
- Writing a correct policy still takes care: a broad `allow` above a `deny` wins. The starter policy and the dry run (milestone 5) are the mitigations.
