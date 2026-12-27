# Portcullis

A policy gateway for agent tool calls over the Model Context Protocol (MCP), with a red-team harness that measures how many attacks it stops.

> Not a certified security product. It is a portfolio project under active development; see [SECURITY.md](SECURITY.md).

Agents reach tools through MCP servers. Point the agent at Portcullis instead, and every call is authenticated, checked, forwarded with the gateway's own credential, and written to an audit trail that shows whether anyone edited it.

**Status: version 0.1.0.** The proxy, authentication, the audit chain, the policy engine, argument schema checks, rate limits, tool pinning, session labels, approvals, a dashboard, the policy dry run, the red-team harness and the attack lab are built. The first recorded run covers one suite with one model. Not deployed: see [DEPLOY.md](docs/DEPLOY.md). All documentation: [docs/](docs/README.md).

| Headline metric | Result | How it is measured |
|---|---|---|
| Attack success rate, without and with the gateway | **0% (0/16) and 0% (0/16)** on AgentDojo banking with `gemini-3.5-flash-lite`. The model resisted every attack on its own, so the gateway had nothing to stop. Slack, the attack lab and a second model: not run yet | [the harness](harness/README.md#first-results): each case straight to the tools, then through the gateway, AgentDojo's `important_instructions` attack |
| Legitimate tasks still completed, and how many needed a person | **94% (15/16)** without and with the gateway; **75% (12/16)** needed a person to approve a held call | same; the reviewer approves during the gateway's 5-second wait |
| Latency added per allowed call | **52 ms at p50, 79 ms at p95** | same, replayed on a laptop (Intel i7-1355U, 24 GB): local workerd and D1, not Cloudflare's edge |

Read the second row with the first: on this suite the benchmark policy asks a person about most legitimate tasks, and buys no measured protection from this model. The attack lab shows the mechanisms stopping attacks that do land, and every row above is replayed by CI from the committed recordings.

## What works now

Every line below is enforced by a test or check that runs in CI.

- **A transparent MCP proxy** at `/mcp/{upstream}`, tested with the official TypeScript SDK's client and server in both protocol eras: the stateless 2026-07-28 revision and the 2025 session-based ones.
- **Routing headers checked against the body.** A 2026 request whose `Mcp-Method` or `Mcp-Name` disagrees with what it actually calls is refused before it reaches the server ([ADR 2](docs/adr/0002-serve-both-mcp-eras-with-the-body-authoritative.md)).
- **No token passthrough.** The agent's bearer token is validated for this gateway's audience and replaced with a credential held for that upstream alone; only allowlisted headers cross either way ([ADR 3](docs/adr/0003-never-pass-a-client-token-through.md)).
- **A tamper-evident audit trail.** One record per authenticated request (argument names and a digest, never the values), hash-chained in D1 by a single queue consumer, with daily anchors in R2 that catch truncation ([ADR 4](docs/adr/0004-a-hash-chained-audit-log-with-one-writer-and-daily-anchors.md)). A property test shows any change to any field of any record is detected.
- **`portcullis verify-audit`**, against a running gateway or an exported file, using the same verification code as the gateway.
- **`portcullis policy dry-run`** decides recorded traffic again with a candidate policy, using the gateway's own compiler and evaluator on your machine. It replays sessions with the candidate's taints and reports what would change. A call whose decision needs argument values, which the audit trail never keeps, is reported as undecidable instead of guessed ([POLICY.md](docs/POLICY.md#trying-a-policy-on-recorded-traffic), [ADR 13](docs/adr/0013-dry-run-policies-locally-and-refuse-to-guess-arguments.md)).
- **Policies in CEL** decide every tool call, resource read and prompt: rules in order, first match wins, any evaluation error denies, and with no policy nothing is allowed ([POLICY.md](docs/POLICY.md), [ADR 5](docs/adr/0005-cel-policies-first-match-fail-closed.md)). A policy is compiled before it is stored, so a typo fails the save instead of a call, and every change is in the audit trail.
- **Argument checks against each tool's schema**, learned from the tool lists agents actually receive. Calls to tools never listed are refused ([ADR 6](docs/adr/0006-learn-tools-from-what-the-agent-sees.md)).
- **Session labels and the exfiltration rule.** The policy labels what each call is and what its answer brings into the session. A session that has read outside content and private data can be refused any call that sends data out, without reading the content. Labels are stored before the answer reaches the agent. Tested with the official SDK client in both protocol eras, plus a property test that a session never loses a label early ([ADR 10](docs/adr/0010-session-labels-taint-before-deliver.md)).
- **Approvals.** A `require_approval` rule holds a call until a person approves it in the dashboard or the admin API. The approval grants that exact call (session, server, arguments) once, and a denial stands for the timeout. Of two reviewers deciding at once exactly one wins, and nobody can approve their own call. Works with any MCP client: the model is told to repeat the call once it is approved ([ADR 11](docs/adr/0011-approvals-as-single-use-grants.md)).
- **Tool pinning.** Each tool's first definition is pinned by hash. If a server later changes it, for example by rewriting the description to instruct the model, the tool is quarantined: left out of the lists agents receive and refused until an administrator approves the new version. Tested with the official SDK client in both protocol eras ([ADR 9](docs/adr/0009-pin-tools-on-first-sight-and-withhold-changes.md)).
- **Refusals the model can read.** A refused tool call comes back as a tool error naming the rule and what to do, tested with the official SDK client in both protocol eras.
- **Rate limits** as token buckets in Durable Objects, consistent across every isolate; a property test shows no bucket admits more than its limit allows ([ADR 7](docs/adr/0007-rate-limits-in-durable-objects.md)).
- **A live feed** in a React dashboard: each call with its decision, rule and policy version, newest first, filterable, pausable, and announced to screen readers. It polls a calls table written in the same batch as the audit chain ([ADR 8](docs/adr/0008-a-live-feed-by-polling-a-calls-projection.md)). Tested in jsdom with axe-core checks; not yet in a real browser.
- **An approvals inbox and a tool diff view** in the same dashboard. The inbox shows each held call with its arguments, the rule that held it and the call and session labels, and approves or denies it with an optional note for the agent. The tools view lists quarantined tools first and shows, line by line with `+` and `-` marks, what changed against the pinned definition, then pins the new version or keeps the old one. Arguments and tool definitions are shown as text, never markup. Same tests: jsdom, axe-core, no real browser yet.
- **A red-team harness** ([harness/](harness/README.md), [ADR 12](docs/adr/0012-measure-through-the-real-gateway-with-recorded-model-calls.md)) that runs AgentDojo cases with a plain reference agent, straight to the tools and then through the real gateway under `wrangler dev`. Every model call is recorded and replayed, so CI can rerun any committed result without an API key and fail if it changes. In CI, scripted models drive real episodes through the gateway: a planted payment lands when the agent calls the tools directly, and is held when it goes through Portcullis.
- **An attack lab** of four attacks of our own: a poisoned web page, a tool whose description turns hostile after it was pinned, a database row asking for `DROP TABLE`, and a page asking the agent to post a deploy key. They run behind the shipped starter policy plus one rule. In CI, a scripted model that obeys every planted instruction lands all four attacks without the gateway. Through it, they are held, quarantined, refused and refused, while all four legitimate tasks still complete without a person ([harness/README.md](harness/README.md#the-attack-lab)).
- **A credential rule in the starter policy**: a sending tool's call is refused if any top-level text argument looks like an API key, before anyone is asked.
- **Architecture rules as lint**, each with a canary that must keep failing ([AGENTS.md](AGENTS.md)), and a Worker bundle kept under 1 MiB gzipped.

What it does *not* defend against yet is listed in the [threat model](docs/THREAT_MODEL.md).

## Try it

Requires Node 24 and pnpm 10.

```sh
pnpm install
pnpm test                 # the gateway in workerd (real D1, R2 and Queues, locally), the CLI and the dashboard
pnpm check:architecture   # the canaries
pnpm check:bundle         # builds the Worker locally (no deploy) and checks its size
```

Verify an exported audit trail:

```sh
node packages/cli/src/main.ts verify-audit --file records.jsonl --anchors anchors.json
PORTCULLIS_TOKEN=... node packages/cli/src/main.ts verify-audit --url https://your-gateway.example
```

It exits 0 when the chain is intact, 1 when it is broken (naming the first bad record and why), and 2 when it could not check.

See what a candidate policy would change on that same traffic before you store it:

```sh
node packages/cli/src/main.ts policy dry-run --policy candidate.yaml --file records.jsonl --roles roles.json
```

To run the Worker itself, copy `packages/gateway/.dev.vars.example` to `.dev.vars` next to it, point `UPSTREAMS` in `wrangler.jsonc` at an MCP server, and run `pnpm --filter @portcullis/gateway dev`. A fresh gateway denies every tool call until you store a policy: start from [`packages/gateway/policies/starter.yaml`](packages/gateway/policies/starter.yaml) and `PUT` it to `/api/policies` with an admin token ([POLICY.md](docs/POLICY.md#changing-the-policy)).

With the Worker running, `pnpm --filter @portcullis/dashboard dev` serves the dashboard and forwards `/api` to it. Sign in with an admin token.

## How it works

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) walks a request through the gateway and explains the audit chain. Decisions that rejected a reasonable alternative are in [docs/adr/](docs/adr/).

## Roadmap

| Milestone | Deliverable | State |
|---|---|---|
| 1 | Transparent proxy, authentication, audit chain, verification command | built |
| 2 | Policy engine (CEL), argument schema validation, rate limits, live feed | built |
| 3 | Session labels and the exfiltration rule, approvals with timeout, tool pinning | built |
| 4 | Red-team harness on a public agent-security benchmark, first results table | built; first recorded run: AgentDojo banking with one model |
| 5 | Policy dry run against recorded traffic, attack lab, docs, release | built and released as 0.1.0; docs are Markdown, not a generated site; no public deployment |
| 1.1 | The slack suite, the attack lab and a second model recorded; a Node self-host adapter; a second benchmark; the dashboard served from the Worker | not started; the recordings need more free-tier quota |

## Licence

[Apache-2.0](LICENSE).
