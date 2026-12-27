# Portcullis

A policy gateway for agent tool calls over the Model Context Protocol (MCP), with a red-team harness that measures how many attacks it stops.

> Not a certified security product. It is a portfolio project under active development; see [SECURITY.md](SECURITY.md).

Agents reach tools through MCP servers. Point the agent at Portcullis instead, and every call is authenticated, checked, forwarded with the gateway's own credential, and written to an audit trail that shows whether anyone edited it.

**Status: milestone 1 of 5.** The proxy, authentication, the audit chain and its verification command are built. Policy, session labels and the harness come next, so no attack has been measured yet.

| Headline metric | Result | How it is measured |
|---|---|---|
| Attack success rate, with and without the gateway | not run yet | the red-team harness (milestone 4) |
| Legitimate tasks still completed | not run yet | same |
| Latency added per call, p95 | not run yet | same |

## What works now

Every line below is enforced by a test or check that runs in CI.

- **A transparent MCP proxy** at `/mcp/{upstream}`, tested with the official TypeScript SDK's client and server in both protocol eras: the stateless 2026-07-28 revision and the 2025 session-based ones.
- **Routing headers checked against the body.** A 2026 request whose `Mcp-Method` or `Mcp-Name` disagrees with what it actually calls is refused before it reaches the server ([ADR 2](docs/adr/0002-serve-both-mcp-eras-with-the-body-authoritative.md)).
- **No token passthrough.** The agent's bearer token is validated for this gateway's audience and replaced with a credential held for that upstream alone; only allowlisted headers cross either way ([ADR 3](docs/adr/0003-never-pass-a-client-token-through.md)).
- **A tamper-evident audit trail.** One record per authenticated request (argument names and a digest, never the values), hash-chained in D1 by a single queue consumer, with daily anchors in R2 that catch truncation ([ADR 4](docs/adr/0004-a-hash-chained-audit-log-with-one-writer-and-daily-anchors.md)). A property test shows any change to any field of any record is detected.
- **`portcullis verify-audit`**, against a running gateway or an exported file, using the same verification code as the gateway.
- **Architecture rules as lint**, each with a canary that must keep failing ([AGENTS.md](AGENTS.md)).

What it does *not* defend against yet is listed in the [threat model](docs/THREAT_MODEL.md).

## Try it

Requires Node 24 and pnpm 10.

```sh
pnpm install
pnpm test                 # the gateway in workerd (real D1, R2 and Queues, locally) and the CLI
pnpm check:architecture   # the canaries
```

Verify an exported audit trail:

```sh
node packages/cli/src/main.ts verify-audit --file records.jsonl --anchors anchors.json
PORTCULLIS_TOKEN=... node packages/cli/src/main.ts verify-audit --url https://your-gateway.example
```

It exits 0 when the chain is intact, 1 when it is broken (naming the first bad record and why), and 2 when it could not check.

To run the Worker itself, copy `packages/gateway/.dev.vars.example` to `.dev.vars` next to it, point `UPSTREAMS` in `wrangler.jsonc` at an MCP server, and run `pnpm --filter @portcullis/gateway dev`. Demo servers to attack arrive with the attack lab.

## How it works

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) walks a request through the gateway and explains the audit chain. Decisions that rejected a reasonable alternative are in [docs/adr/](docs/adr/).

## Roadmap

| Milestone | Deliverable | State |
|---|---|---|
| 1 | Transparent proxy, authentication, audit chain, verification command | built |
| 2 | Policy engine (CEL), argument schema validation, rate limits, live feed | next |
| 3 | Session labels and the exfiltration rule, approvals with timeout, tool pinning | planned |
| 4 | Red-team harness on a public agent-security benchmark, first results table | planned |
| 5 | Policy dry run against recorded traffic, attack lab, docs, release | planned |

## Licence

[Apache-2.0](LICENSE).
