# Documentation

Start with the [project README](../README.md) for what Portcullis is and what works.

## Using it

- [Writing policies](POLICY.md): rules, conditions, labels and sessions, approvals, rate limits, what the agent sees, changing a policy, and trying one on recorded traffic first.
- [The starter policy](../packages/gateway/policies/starter.yaml): a commented starting point.
- [Deploying to Cloudflare](DEPLOY.md).
- `portcullis verify-audit` and `portcullis policy dry-run`: the [README](../README.md#try-it) and [POLICY.md](POLICY.md#trying-a-policy-on-recorded-traffic).

## How it works

- [Architecture](ARCHITECTURE.md): a request's path through the gateway, the audit chain, and the harness.
- [Threat model](THREAT_MODEL.md): what is defended, by what, with which test, and the known gaps.
- [Decision records](adr/): each choice that rejected a reasonable alternative.

## Measuring it

- [The red-team harness](../harness/README.md): AgentDojo through the real gateway, record and replay, the first results, and the attack lab.

## Writing

- [Launch post draft](launch-post-draft.md): not published.

These are plain Markdown files. A generated documentation site is not built.
