# Changelog

Notable changes to Portcullis. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

### Fixed

- The dashboard's dev server showed the page unstyled: its Content Security Policy blocked the inline styles Vite injects. Development now allows inline styles; the built dashboard keeps the strict policy.

## 0.1.0 - 2026-12-27

The first release: the gateway, the CLI, the dashboard, the harness and the attack lab, with the first recorded results. Not deployed publicly.


### Added

- A documentation index, deployment instructions (not yet run against an account) and a launch post draft.
- The first recorded results: AgentDojo banking with `gemini-3.5-flash-lite`, every case finished, with recordings, transcripts and an analysis; CI replays them.

- `portcullis policy dry-run`: decides the audit trail's recorded calls again with a candidate policy, replaying sessions with its taints, and reports what changes. A call whose decision needs argument values is reported as undecidable. `--fail-on-change` exits 1 for use in CI. The gateway exports the pure module as `@portcullis/gateway/policy-dry-run`.
- The attack lab (`--suite lab`): four attacks of our own, written as an AgentDojo suite: a poisoned web page, a tool rug pull through the tool's own description, a database row asking for `DROP TABLE`, and a credential posted out. Run behind the starter policy plus one rule; a lab run writes `lab.md`, a card-by-card table. CI runs it through the gateway with a scripted model that obeys every planted instruction.
- The starter policy's `no-credentials-out` rule: a sending tool's call is refused if a top-level text argument looks like an API key.
- The harness offers the model each tool's description as the server or gateway listed it, and records which tools the gateway withheld.
- The harness retries a model call the API answers with a server error, three times over about three minutes, then stops making live calls for the run, as it does on a quota refusal.

- The red-team harness (`harness/`, Python with uv): AgentDojo's banking and slack suites served over MCP, a plain reference agent, each case straight to the tools and then through the real gateway under `wrangler dev`, record-and-replay of model calls, a benchmark policy written before any run, a simulated reviewer for utility runs, and a results table. CI lints, type-checks and tests it, drives real episodes through the gateway with scripted models, and replays every committed result.
- The dashboard's approvals inbox (held calls with arguments, rule and labels; approve or deny with a note) and tools view (quarantined first; a line diff of a changed definition against the pinned one; pin it or keep the pinned version), behind a shell with navigation. Self-approval is now the problem code `own_call`, so the dashboard can tell it from a missing admin role.
- Approvals: `require_approval` rules with a `timeout`. A held call waits up to `APPROVAL_WAIT_SECONDS`, then is answered as held. An approval grants the identical call once; a denial stands for the timeout. `GET /api/approvals`, `GET` and `POST /api/approvals/{id}`; decisions are audited; self-approval is refused. The calls feed gains the `held` decision. The starter policy's exfiltration rule now asks for approval.
- Session labels: `classify` entries in the policy label calls (`tool.labels`) and the taints their answers bring into the session (`session.labels`). Sessions are the token subject plus an optional `Portcullis-Session` header, held in a Durable Object per session and ended after `SESSION_IDLE_SECONDS` idle. Taints are stored before the answer reaches the agent, or the answer is withheld. Audit records carry the session, labels and taints. The starter policy gains classify examples and the exfiltration rule.
- Tool pinning: the first definition of each tool is pinned by hash; a changed definition quarantines the tool, withholds it from the tool lists agents receive, and refuses calls to it until approved. `GET /api/tools?status=`, `GET /api/tools/{upstream}/{name}` (versions) and `POST /api/tools/{upstream}/{name}/approve`, audited.
- Policies: YAML with CEL conditions, first match wins, every evaluation error denies, no policy denies everything. Compiled and checked for unknown variables and functions before being stored; versioned in D1; each change audited. `GET` and `PUT /api/policies`.
- Argument checks against each tool's input schema, learned from the `tools/list` answers agents receive (JSON or event streams). Calls to tools never listed are refused. `GET /api/tools`.
- Refused tool calls answered as tool results with `isError: true` (and `resultType` in the 2026-07-28 era); other refusals as JSON-RPC errors -32050 and -32051.
- Rate limits as token buckets, one Durable Object per bucket.
- Audit records name the decision, the policy version and the deciding rule.
- `CACHE_SECONDS`: how long an isolate trusts its copy of the policy and the catalog.
- A starter policy, a policy reference, three decision records, and a bundle-size budget in CI.
- A `calls` table written in the same batch as each chained call, and `GET /api/calls` (cursor, decision, tool, caller and server filters) and `GET /api/calls/{id}`.
- The dashboard: a live feed of calls, polling by cursor, with filters, pause, and screen-reader announcements. Tested with axe-core.
- Lint rules for the dashboard (React hooks, fetch only in the API client) with canaries; CI builds the dashboard.
- Repository scaffold.
- The gateway Worker: an MCP proxy at `/mcp/{upstream}` for the 2026-07-28 revision and the 2025 revisions, with routing headers checked against the body, a streamed body limit, and RFC 9728 protected resource metadata.
- Bearer-token authentication (JWKS or, outside production, a shared secret), audience-bound per RFC 8707, with each upstream's own credential replacing the client's token.
- A hash-chained audit trail: events queued from each request, appended by a single consumer to D1, anchored daily in R2, and verified in windows through an admin API.
- `portcullis verify-audit`, online or offline.
- Architecture rules in ESLint with canaries; CI with lint, format, types, tests with 90% coverage floors, gitleaks and a dependency audit.
- AGENTS.md, architecture, threat model, security policy and four decision records.

### Changed

- The harness's reviewer. Through the gateway, legitimate tasks run twice: once with a reviewer who approves during the gateway's five-second wait (the headline utility), and once with one who approves only after the hold has reached the model (`gateway_late`), which measures whether the model makes the call again.

### Fixed

- The harness sends Gemini 3 models their own earlier turns verbatim, thought signatures included; without them the API refuses the next request.
- The harness reads the API key from an app's prefixed variable (such as `APP_GEMINI_API_KEY`) and from dotenv files saved as UTF-16 or with a byte-order mark, and keeps the Gemini client alive for the whole run.
- Policy evaluation accepts arguments already given as a map.
