# Architecture

What is built as of version 0.1.0. The plan for later versions is in the [README](../README.md#roadmap).

## The shape

```mermaid
flowchart LR
  agent[Agent / MCP client] -- "Bearer token (gateway audience)" --> dp
  subgraph worker[Cloudflare Worker]
    dp["/mcp/{upstream}<br/>data plane"] -- "audit event (waitUntil)" --> q[(Queue)]
    q --> consumer["queue consumer<br/>max_concurrency 1"]
    consumer --> d1[(D1 audit_chain)]
    cron["cron 00:05 UTC"] --> r2[(R2 anchors)]
    cron -. reads head .-> d1
    cp["/api/audit/*<br/>control plane"] -.-> d1
    cp -.-> r2
    consumer --> calls[(D1 calls)]
    cp -.-> calls
    dp -- "named calls" --> gate["gate: catalog, schema,<br/>policy, rate limit"]
    gate -.-> d1
    gate -.-> rl[("Durable Object<br/>per rate-limit bucket")]
    gate -.-> sess[("Durable Object<br/>per session: labels")]
  end
  dp -- "upstream's own credential,<br/>allowlisted headers" --> up[MCP server]
  cli["portcullis verify-audit"] -- "admin token" --> cp
  dash["dashboard"] -- "admin token, every 2 s" --> cp
```

One Worker serves three entry points: `fetch` (the data plane and the control plane), `queue` (the audit writer) and `scheduled` (the daily anchor). Everything the handlers need arrives through `Deps` (`src/deps.ts`): configuration, the authenticator, the outbound fetcher, the audit sink and stores, a clock and an id source. Tests swap any of them; `index.ts` is the only file that wires the real ones.

## A request through the data plane

`proxy/data-plane.ts`, in order:

1. **Authenticate.** The bearer token must be signed by the configured key source, unexpired (30 s tolerance), carry `sub`, come from the configured issuer, and be meant for this gateway: its audience is the gateway's origin or the upstream's own resource URI (RFC 8707). Failure is 401 with a `WWW-Authenticate` header pointing at the RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp/{upstream}`. Nothing is audited before this step: an unauthenticated request has no principal to record.
2. **Find the upstream.** Unknown names are 404, recorded as a refusal (a name that could not be configured is recorded as `(invalid)`).
3. **Check the transport.** POST with `application/json`, or GET and DELETE for 2025-era sessions. The body is read with a hard stop at the size limit (1 MiB by default), whether or not it declares a length.
4. **Parse and check** (`protocol/mcp.ts`, pure). One JSON-RPC message, no batches. The era is decided by the revision claimed in `params._meta`: a 2026-07-28 request must carry routing headers that match its body (`Mcp-Method` always; `Mcp-Name` on `tools/call`, `resources/read` and `prompts/get`; values may use the `=?base64?…?=` form); a 2025-era request is checked against `MCP-Protocol-Version` or defaults to 2025-03-26. See [ADR 2](adr/0002-serve-both-mcp-eras-with-the-body-authoritative.md).
5. **Decide** (`gate/decide.ts`), for requests that act on a named capability: `tools/call`, `resources/read`, `prompts/get`. Everything else passes through.
   - For a tool call, the tool must be in the catalog and not quarantined, and its arguments must match the input schema of its pinned definition (`inspect/schema.ts`). Failing any of these is a `reject`.
   - The policy's `classify` entries label the call (all matching entries apply; an error denies), and the session's labels are read from its Durable Object. The session is the token subject plus the optional `Portcullis-Session` header ([ADR 10](adr/0010-session-labels-taint-before-deliver.md)).
   - The policy in force decides (`policy/`, pure): rules in order, first match wins, every evaluation error denies, no policy denies everything. Rules see the call's labels and the session's. See [POLICY.md](POLICY.md) and [ADR 5](adr/0005-cel-policies-first-match-fail-closed.md).
   - A `rate_limit` verdict takes a token from its bucket, a Durable Object per bucket ([ADR 7](adr/0007-rate-limits-in-durable-objects.md)).
   - A `require_approval` verdict (`gate/approval.ts`) uses a standing grant for this exact call if there is one. Otherwise it refuses at once if a denial stands, or opens an approval request (one per call), waits up to `APPROVAL_WAIT_SECONDS` for a decision, and answers that the call is held ([ADR 11](adr/0011-approvals-as-single-use-grants.md)).
   - A refused tool call is answered as a tool result with `isError: true` and a sentence the model can act on; other methods get a JSON-RPC error ([ADR 6](adr/0006-learn-tools-from-what-the-agent-sees.md)).
6. **Forward and taint** (`proxy/forward.ts`). Only allowlisted request headers go up; the client's token is replaced with the upstream's credential ([ADR 3](adr/0003-never-pass-a-client-token-through.md)). Redirects are not followed. The response streams back with an allowlisted set of headers; an upstream 401, 403 or redirect becomes 502. Once the upstream has answered, the call's taints are stored in the session, and only then is the answer passed on; if they cannot be stored the answer is withheld (502).
7. **Pin tools.** A successful `tools/list` answer is read (an event stream only until the answer arrives) and its tools recorded: each definition is hashed, the first one seen for a tool is pinned, and a different one quarantines the tool. The agent receives the answer with only active, pinned tools in it ([ADR 9](adr/0009-pin-tools-on-first-sight-and-withhold-changes.md)).
8. **Audit.** One event per authenticated request, sent in the background so the answer never waits for it. It names the decision, the reason, and the policy version and rule that decided.

Every refusal is a JSON-RPC error with the request id echoed in `x-request-id`; errors elsewhere use the problem envelope.

## The audit chain

`audit/chain.ts` is pure (plus WebCrypto's SHA-256). A record is `{seq, prevHash, payload, hash}` with `hash = sha256(seq \n prevHash \n payload)` and the payload in RFC 8785 canonical JSON. `verifyChain` walks records in order and reports the first break: a gap in sequence, a wrong previous hash, a wrong hash, a payload that is not canonical, an anchor that disagrees, or an anchor beyond the last record (truncation). See [ADR 4](adr/0004-a-hash-chained-audit-log-with-one-writer-and-daily-anchors.md).

`audit/writer.ts` holds the three operations around it:

- `appendEvents` drops events already stored or repeated in the batch (queues deliver at least once), links the rest to the head, and appends them in one D1 batch, with a row in the `calls` projection for each call event. If another writer took the next sequence number the insert fails and the queue redelivers.
- `writeAnchor` stores today's head in R2.
- `verifyWindow` verifies up to 1,000 records from a starting point and hands back where the next window starts, so a chain of any length is verified in bounded requests.

An audit event (`audit/event.ts`) holds who, which upstream, the era and revision, the JSON-RPC kind, method and id, the tool name, the argument names, a digest of the arguments, the decision, the reason, the policy version and rule, the session id, the call's labels, the session's labels and the taints added, the status and the latency. Never the argument values.

## Policies, the catalog and the caches

Policy versions live in D1 (`policies`, append-only; the newest is in force). `PUT /api/policies` compiles a policy before storing it and records the change in the audit chain. Each isolate compiles the version in force once and keeps it for `CACHE_SECONDS` (15 by default); the isolate that stored a version uses it at once.

The tool catalog lives in D1: `tools` holds one row per upstream and tool, with its pinned hash and status, and `tool_versions` holds every definition seen. Recording a list is one batch of four statements, whatever the list's length. Isolates cache hits, never misses. `GET /api/tools/{upstream}/{name}` shows the versions, and `POST …/approve` pins one; approvals are audit records.

`createGate` in `app.ts` builds these caches once per app, which `index.ts` builds once per isolate.

## Approvals

Approval requests live in D1 (`approvals`). Each is bound to one call by a fingerprint: the SHA-256 of the session key, upstream, method, target and arguments. Every change of state is one conditional statement:
- holding inserts unless the call already has a pending request (a partial unique index);
- deciding updates only a pending, unlapsed request, so of concurrent decisions exactly one wins;
- using a grant updates only an approved, unexpired one, so a grant admits one call.

Times are stored as epoch milliseconds, so expiry is arithmetic in SQL. Arguments are stored while a request is pending and cleared when it is decided or lapses. Decisions are audit records (`type: "approval"`).

## The control plane

`/api/policies` (GET, PUT), `/api/tools` (and each tool's versions and approval), `/api/approvals` (list, read, decide), `/api/calls`, `/api/calls/{id}`, `/api/audit/records`, `/api/audit/anchors` and `/api/audit/verify` need a token with the admin role (`portcullis:admin` by default, read from the `roles` claim). Records page by sequence number.

The CLI (`packages/cli`) runs `verify-audit` against that API or against exported files. Both call the same `verifyChain`, imported from the gateway package, so the offline check is the same code as the online one.

## The calls feed and the dashboard

The `calls` table holds one row per call event: who, which upstream, the method and tool, the decision, reason, rule and policy version, the status and the latency. It is written in the chain's own batch, so it never holds a call the chain lacks; the chain stays the record of truth ([ADR 8](adr/0008-a-live-feed-by-polling-a-calls-projection.md)). `GET /api/calls` returns the newest 100 calls, or with `after` every call past that `seq` in order (up to 500), filtered by decision, tool, caller or server. `GET /api/calls/{id}` returns one call with its chain record.

`packages/dashboard` is a React app built with Vite. `src/api/client.ts` is the only code that calls `fetch` (lint rule, with a canary); it checks the shape of each answer and turns 401 and 403 into one error, which sends the user back to sign in. `src/feed/useLiveCalls.ts` polls every 2 seconds for calls after the newest `seq` it holds, skips while the tab is hidden, aborts a request that a change of filter or pause makes stale, and keeps the newest 500 rows. Changing the filters starts a new feed. The admin token is kept in `sessionStorage`, so it lasts for the tab and no longer. In development Vite forwards `/api` to the Worker; serving the built dashboard from the Worker is not done yet.

Two more views share the shell. `src/approvals/` polls `GET /api/approvals?status=pending` every 5 seconds and posts each decision; a 409 (already decided or lapsed) and a 403 with the problem code `own_call` (the reviewer's own call) are explained in place, while any other 401 or 403 signs the user out. `src/tools/` lists the catalog, quarantined tools first, and for one tool fetches its versions and diffs the pinned definition against a changed one. Both sides are printed as JSON with keys sorted, the same canonical form the pinning hash uses, so a reordering the hash ignores shows no change either; `diff.ts` is a longest-common-subsequence line diff, with a property test that each side can be recovered from it. Approving pins the shown version; "Keep the pinned version" approves the pinned hash, which ends the quarantine without the change. All requests go through one `Api` object (`GATEWAY` in `client.ts`), which tests replace piece by piece.

## The harness

`harness/` measures the gateway from outside, as an agent sees it ([ADR 12](adr/0012-measure-through-the-real-gateway-with-recorded-model-calls.md), [harness/README.md](../harness/README.md)). A tool bridge serves an AgentDojo suite's tools as an MCP server, acting on the environment AgentDojo scores. The reference agent (AgentDojo's prompt and loop, Gemini) lists and calls tools over MCP. Each case runs straight to the bridge, then through the gateway, which runs under `wrangler dev` with a config the harness generates: fresh local state, the benchmark policy, `APPROVAL_WAIT_SECONDS=5` (a simulated reviewer approves during the wait in utility runs), and an HS256 key made for the run. Model answers are recorded by a digest of the request (masking only approval ids and clock times) and replayed, so CI reruns committed results without a key. The attack lab is a suite of our own in the same form; its MCP server can change a tool's description mid-run, which is how the rug pull reaches the agent.

## The policy dry run

`portcullis policy dry-run` reads audit records (an exported file, or `GET /api/audit/records` with an admin token), keeps the decided tool calls, resource reads and prompts, and decides them again in order with a candidate policy. It runs in the CLI, importing the gateway's pure compiler and evaluator (`@portcullis/gateway/policy-dry-run`), so nothing new runs in the Worker. Sessions are rebuilt from the candidate's own taints. Because the trail keeps argument names but not values, a call whose decision touches `args` is reported as undecidable ([ADR 13](adr/0013-dry-run-policies-locally-and-refuse-to-guess-arguments.md)).

## Configuration

`CACHE_SECONDS` (0 to 300, default 15) sets how long an isolate trusts its copy of the policy and the catalog. `SESSION_IDLE_SECONDS` (60 to 86,400, default 3,600) sets how long a session keeps its labels without a call. `APPROVAL_WAIT_SECONDS` (0 to 50, default 20) sets how long a held call waits for a decision before it is answered.

`config.ts` turns Worker variables into a typed `Config` or refuses to start; the Worker then answers 503 for every request. `APP_ENV` defaults to `production`, the strictest setting. It refuses: both or neither of `JWT_JWKS_URL` and `JWT_SECRET`; `JWT_SECRET` in production or shorter than 32 bytes; a non-https JWKS URL; non-https upstreams outside local; upstream names outside `[a-z][a-z0-9-]{0,31}`; a body limit outside 1 KiB to 16 MiB.

## Ports

`ports/` defines `AuditStore`, `AnchorStore`, `AuditSink`, `CallLog`, `PolicyStore`, `ToolCatalog`, `RateLimiter`, `Sessions` and `Approvals`. The Cloudflare adapters (D1, R2, Queues, Durable Objects) are the only code that names platform types (rule 3 in [AGENTS.md](../AGENTS.md)); tests use in-memory stores with the same uniqueness guarantees, and the integration tests run the real adapters in workerd.
