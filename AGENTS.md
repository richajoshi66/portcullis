# Working in this repository

Rules for anyone changing this code, human or AI assistant. Every rule names the check that enforces it. A rule without a check is only a wish: add the check first, then the rule.

The system as built is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), the policy language in [docs/POLICY.md](docs/POLICY.md), what it defends against and what it does not in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), and the decisions that rejected a reasonable alternative in [docs/adr/](docs/adr/).

## Layout

```text
packages/gateway/          # the Cloudflare Worker
├── src/
│   ├── protocol/          # mcp.ts: parse one MCP message and check it against its headers;
│   │                      # sse.ts: event streams; tools.ts: tool lists (all pure)
│   ├── policy/            # read, compile, classify and evaluate policies; token-bucket and
│   │                      # session-label arithmetic (pure)
│   ├── inspect/schema.ts  # check tool arguments against their input schema (pure)
│   ├── gate/              # deciding a named call: catalog, schema, policy in force, rate limit,
│   │                      # approvals (approval.ts)
│   ├── audit/             # chain.ts: hashing and verification (pure); event.ts: the record;
│   │                      # writer.ts: append a batch, write the daily anchor, verify a window
│   ├── auth/token.ts      # bearer tokens: audience, issuer, expiry, algorithms
│   ├── proxy/             # data-plane.ts: the request lifecycle; forward.ts: header allowlist,
│   │                      # credential swap, streaming
│   ├── control/routes.ts  # the admin API: policies, tools, approvals, calls, audit records, anchors,
│   │                      # verification
│   ├── ports/             # storage interfaces; cloudflare/ holds the only D1, R2 and Queue code
│   ├── core/              # JSON logs, error envelopes, request ids
│   ├── config.ts          # the only reader of Worker variables (besides index.ts)
│   ├── app.ts deps.ts     # routes, and everything injected into them
│   └── index.ts           # entry point: fetch, the audit queue consumer, the daily anchor cron
├── migrations/            # D1 schema
├── policies/starter.yaml  # a documented starting policy, compiled by the tests
└── test/                  # unit/, and integration/ running in workerd with real D1, R2 and Queues
packages/cli/              # `portcullis verify-audit`, offline or against a running gateway
packages/dashboard/        # React + Vite: the live feed, the approvals inbox, the tools view
├── src/api/client.ts      # the only code that calls fetch; checks every answer's shape; GATEWAY
├── src/api/usePoll.ts     # load, poll, abort on change, skip while hidden
├── src/feed/              # useLiveCalls.ts: cursor polling; merge.ts (pure); the views
├── src/approvals/         # the inbox: held calls, approve or deny with a note
├── src/tools/             # the catalog, quarantined first; diff.ts (pure) against the pinned definition
├── src/auth/              # the token form
└── test/                  # jsdom, Testing Library and axe-core
harness/                   # Python (uv): the red-team harness, see harness/README.md
├── portcullis_harness/    # bridge.py (suite tools as MCP), gateway.py (wrangler dev), agent.py, model.py (record/replay), run.py, report.py
├── policies/agentdojo.yaml  # the benchmark policy; its digest is stored with every summary
├── recordings/            # model answers by request digest, one JSON-lines file per model
├── results/               # committed runs: episodes, transcripts, summary.json, table.md
└── tests/                 # unit tests, and real episodes through the gateway with scripted models
scripts/architecture.test.ts  # the canaries: one deliberately bad snippet per rule
docs/                      # ARCHITECTURE.md, THREAT_MODEL.md, adr/
```

## Rules

| # | Rule | Enforced by |
|---|---|---|
| 1 | Outbound HTTP from the gateway goes through the injected fetcher; only `index.ts` touches the runtime's `fetch` | ESLint `no-direct-fetch` (`no-restricted-globals`), with a canary |
| 2 | Worker variables and bindings are read only in `config.ts` and `index.ts` | ESLint `env-only-in-config`, with a canary |
| 3 | D1, R2, Queues, KV and Durable Object types, and `cloudflare:*` imports, appear only under `ports/cloudflare/` and in `index.ts` | ESLint `cloudflare-only-in-ports`, with canaries for a type and an import |
| 4 | Code that decides (`protocol/`, `audit/chain.ts`, `policy/`, `inspect/`) imports no framework, storage, network or wiring module, and reads no clock and no randomness | ESLint `decisions-are-pure`, with canaries for imports of storage, the network and the policy store, `Date.now`, `new Date`, `Math.random` and `crypto.randomUUID` |
| 5 | Every architecture rule has a canary that keeps failing, and an allowed control that keeps passing | `pnpm check:architecture` (`scripts/architecture.test.ts`) in CI |
| 6 | The gateway never forwards the client's token: each upstream gets its own credential, and only allowlisted headers cross in either direction | `proxy.test.ts`: the upstream sees its credential, never the client's, and no unlisted header |
| 7 | A modern (2026-07-28) request whose routing headers disagree with its body is refused before it reaches the upstream | `protocol.test.ts`, `proxy.test.ts` (-32020, upstream never called) |
| 8 | Every authenticated request leaves one audit record, which stores argument names and a digest, never argument values, and names the decision, the policy version and the rule | `proxy.test.ts`, `integration/policy.test.ts`, `worker.test.ts` |
| 9 | Any change to a stored audit record, its order or its anchor is detected by verification | `chain.test.ts`, including a property test over every field; `writer.test.ts`; the CLI tests |
| 10 | The audit chain has one writer: the queue consumer runs with `max_concurrency` 1, and the table refuses a repeated `seq` or event id | `wrangler.jsonc`; `migrations/0001_audit_chain.sql`; `worker.test.ts` redelivers overlapping batches and inserts a taken `seq` directly |
| 11 | Configuration fails closed: one key source, no shared secret in production, https everywhere outside local | `config.test.ts`; the Worker answers 503 when misconfigured |
| 12 | Code is lint-clean (typescript-eslint strict, type-checked), formatted, and passes `tsc` strict | `pnpm lint`, `pnpm format:check`, `pnpm typecheck` in CI |
| 13 | Coverage stays at or above 90% for statements, branches, functions and lines, in every package | thresholds in each `vitest.config.ts` (`vite.config.ts` for the dashboard) |
| 14 | No secrets in the repository | gitleaks in pre-commit and CI; the one allowlist entry is scoped by path, rule and exact literal |
| 15 | No dependency with a known high or critical advisory | `pnpm audit --audit-level high` in CI |
| 16 | Policy decides every `tools/call`, `resources/read` and `prompts/get`; with no policy, or when a condition errors, the call is denied | `policy.test.ts`, including a property test that no erroring rule allows; `integration/policy.test.ts` |
| 17 | A policy is stored only if it compiles; unknown variables and functions fail the save, and each change is audited | `policy.test.ts`, `control.test.ts` |
| 18 | A tool call reaches the upstream only for a tool learned from a `tools/list` answer, not quarantined, with arguments that match its pinned schema | `integration/policy.test.ts`, `pinning.test.ts` |
| 19 | A rate-limit bucket never admits more than its limit plus what the elapsed time refills, counted once across isolates | `bucket.test.ts` (property test), `adapters.test.ts` |
| 20 | Refused tool calls are tool results with `isError: true` (with `resultType` in the 2026 era); other refusals are JSON-RPC errors | `integration/policy.test.ts`, with the official SDK client in both eras |
| 21 | The starter policy compiles and decides as its comments say | `starter-policy.test.ts` |
| 22 | The Worker bundle stays under 1 MiB gzipped | `pnpm check:bundle` in CI |
| 23 | Every call event in the chain has its row in `calls`, written in the same batch; the feed pages by `seq` without skipping or repeating | `writer.test.ts`, `worker.test.ts`, `control.test.ts` |
| 24 | The dashboard calls the gateway only through `src/api/client.ts` | ESLint `fetch-only-in-client` (`no-restricted-globals`), with a canary and an allowed control |
| 25 | Dashboard hooks follow the React rules, including complete effect dependencies | `eslint-plugin-react-hooks` recommended, `exhaustive-deps` as an error, with a canary |
| 26 | The dashboard has no axe-core violations in the states its tests render, and shows untrusted names, arguments and tool definitions as text | `app.test.tsx`, `views.test.tsx` |
| 27 | A tool's first definition is pinned; a changed definition quarantines it, is withheld from every tool list the agent receives, and is pinned only by an audited approval | `pinning.test.ts`, `adapters.test.ts`, `control.test.ts` |
| 28 | If the catalog cannot be updated, the agent gets an error, never an unchecked tool list | `integration/policy.test.ts` |
| 29 | Taint before deliver: an answer's taints are stored in the session before any of the answer reaches the agent, or the answer is withheld | `labels.test.ts` |
| 30 | A classify entry that errors, or session labels that cannot be read, deny the call; a classify condition cannot read the session | `policy.test.ts`, `labels.test.ts` |
| 31 | A session never loses a label while calls keep coming within its idle window, nor when answers taint it concurrently | `session.test.ts` (property test), `adapters.test.ts` |
| 32 | An approval grants one call: the same session, server, method, target and arguments, once; a denial stands for the timeout | `approvals.test.ts`, `adapters.test.ts` |
| 33 | Of concurrent decisions on one request exactly one wins; one call has at most one pending request; nobody decides their own call | `adapters.test.ts`, `approvals.test.ts` |
| 34 | Arguments of a held call are kept only while it is pending, never in the audit chain; every decision is an audit record | `approvals.test.ts`, `adapters.test.ts` |
| 35 | Every committed harness result reproduces from its recordings without an API key: same cases, decisions and scores | CI step "Committed results reproduce", `portcullis_harness check` |
| 36 | The harness measures the real gateway: tools are reached only over MCP, the gateway runs under `wrangler dev`, and only model answers are replayed | `test_end_to_end.py` |
| 37 | The harness makes no live model call beyond its budget, and none after the first quota refusal or after server errors outlast the retries | `test_model.py` |
| 38 | A policy dry run uses the gateway's own compiler and evaluator, and reports a call as undecidable, never guessed, when deciding it needs argument values the audit trail does not keep | `dry-run.test.ts` (gateway and CLI) |
| 39 | Every attack-lab card lands without the gateway and is stopped through it, under the starter policy plus one rule, with a scripted model that obeys every planted instruction; the lab policy stays the starter word for word plus that rule | `test_end_to_end.py`, `test_lab.py` |

## Commands

```sh
pnpm install
pnpm lint && pnpm format:check
pnpm typecheck
pnpm check:architecture
pnpm test                                   # both packages, with coverage
pnpm check:bundle                           # builds the Worker locally (no deploy) and checks its size
pnpm --filter @portcullis/gateway dev       # the Worker on :8787 (copy .dev.vars.example first)
pnpm --filter @portcullis/dashboard dev     # the dashboard, forwarding /api to :8787
node packages/cli/src/main.ts verify-audit --file records.jsonl --anchors anchors.json
node packages/cli/src/main.ts policy dry-run --policy candidate.yaml --file records.jsonl --roles roles.json
cd harness && uv sync && uv run ruff check . && uv run mypy && uv run pytest --cov
cd harness && uv run python -m portcullis_harness check --out results/<run>   # replay a committed run
```

## Conventions

- Files use LF line endings and Prettier's formatting (`.prettierrc.json`).
- Arguments to tool calls are never logged and never stored. Logs are JSON lines from `core/log.ts`.
- Every error leaves as a JSON-RPC error (on `/mcp`) or the problem envelope `{ "error": { "code", "message", "request_id" } }` (elsewhere).
- Tests that need a real MCP peer use the official SDK (`test/support/upstream.ts`), not hand-written JSON.
