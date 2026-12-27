# 13. Dry-run policies on your own machine, and refuse to guess arguments

Date: 2026-12-27. Status: accepted.

## Context

A policy change can break an agent that worked yesterday, or let through a call it should not have. Before storing a candidate you want to know what it would decide differently on real traffic. The audit chain already records every decided call: who made it, which tool, the session, the decision and the rule. It does not record argument values (only their names and a digest, ADR 4) or the caller's roles (they come from the token).

## Options considered

1. **A dry-run endpoint on the gateway.** It has the data at hand, but every new admin endpoint is attack surface. It would also run untrusted CEL against the whole audit table inside a request budget.
2. **Store argument values so a dry run can be exact.** That would undo ADR 4: the audit chain would hold every payment amount, message body and query.
3. **Guess.** Evaluate rules that read `args` against an empty map and report the result. Such a dry run says "no change" for a rule like `args.amount > 1000` that would in fact change everything.
4. **Run locally with the gateway's own compiler and evaluator, and say "undecidable" where the answer needs argument values.**

## Decision

Option 4: `portcullis policy dry-run`, reading an exported records file or the gateway's records API with an admin token.

- **Same code.** The CLI imports the gateway's `compilePolicy`, `classify` and `evaluate` (`@portcullis/gateway/policy-dry-run`). A candidate that does not compile fails the same way it would fail a `PUT`.
- **Sessions are replayed.** Calls are decided in order. Each session's labels are rebuilt from the candidate's own `classify` taints of the calls it would let through, so a changed `classify` entry shows up in later decisions.
- **Arguments are watched, not guessed.** For a call that had arguments, the candidate gets an empty map that notes any access: `has()`, a lookup, its size, iteration. If deciding the call touched it, the call is reported as undecidable, with the entry or rule that read it. A condition that never reaches `args`, because an earlier part of `&&` was false, decides as usual.
- **Roles are supplied.** A JSON file maps each caller to its roles. Callers it does not name are decided with no roles and listed in the report.
- **Approvals.** A call that went through an approval request is compared as "held", whether the person then granted or declined it: that a person was asked is the policy's part.
- **Rate limits** are reported as "the candidate would meter this call"; buckets are not simulated.

## Consequences

- A candidate whose rules test arguments early, like the starter policy's SQL rule, reports many calls as undecidable. That is the honest answer. Put argument-reading rules after the rules that tell calls apart by tool and labels, and fewer calls depend on them.
- `--fail-on-change` exits 1 when any call would change or cannot be told, so the dry run can gate a policy change in CI.
- Nothing is sent anywhere: the records are read, the decisions made in process, and the report printed.
