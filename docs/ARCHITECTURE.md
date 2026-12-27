# Architecture

What is built as of milestone 1. The plan for later milestones is in the [README](../README.md#roadmap).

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
  end
  dp -- "upstream's own credential,<br/>allowlisted headers" --> up[MCP server]
  cli["portcullis verify-audit"] -- "admin token" --> cp
```

One Worker serves three entry points: `fetch` (the data plane and the control plane), `queue` (the audit writer) and `scheduled` (the daily anchor). Everything the handlers need arrives through `Deps` (`src/deps.ts`): configuration, the authenticator, the outbound fetcher, the audit sink and stores, a clock and an id source. Tests swap any of them; `index.ts` is the only file that wires the real ones.

## A request through the data plane

`proxy/data-plane.ts`, in order:

1. **Authenticate.** The bearer token must be signed by the configured key source, unexpired (30 s tolerance), carry `sub`, come from the configured issuer, and be meant for this gateway: its audience is the gateway's origin or the upstream's own resource URI (RFC 8707). Failure is 401 with a `WWW-Authenticate` header pointing at the RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp/{upstream}`. Nothing is audited before this step: an unauthenticated request has no principal to record.
2. **Find the upstream.** Unknown names are 404, recorded as a refusal (a name that could not be configured is recorded as `(invalid)`).
3. **Check the transport.** POST with `application/json`, or GET and DELETE for 2025-era sessions. The body is read with a hard stop at the size limit (1 MiB by default), whether or not it declares a length.
4. **Parse and check** (`protocol/mcp.ts`, pure). One JSON-RPC message, no batches. The era is decided by the revision claimed in `params._meta`: a 2026-07-28 request must carry routing headers that match its body (`Mcp-Method` always; `Mcp-Name` on `tools/call`, `resources/read` and `prompts/get`; values may use the `=?base64?…?=` form); a 2025-era request is checked against `MCP-Protocol-Version` or defaults to 2025-03-26. See [ADR 2](adr/0002-serve-both-mcp-eras-with-the-body-authoritative.md).
5. *(Milestone 2: policy decides here.)*
6. **Forward** (`proxy/forward.ts`). Only allowlisted request headers go up; the client's token is replaced with the upstream's credential ([ADR 3](adr/0003-never-pass-a-client-token-through.md)). Redirects are not followed. The response streams back with an allowlisted set of headers; an upstream 401, 403 or redirect becomes 502.
7. **Audit.** One event per authenticated request, sent in the background so the answer never waits for it.

Every refusal is a JSON-RPC error with the request id echoed in `x-request-id`; errors elsewhere use the problem envelope.

## The audit chain

`audit/chain.ts` is pure (plus WebCrypto's SHA-256). A record is `{seq, prevHash, payload, hash}` with `hash = sha256(seq \n prevHash \n payload)` and the payload in RFC 8785 canonical JSON. `verifyChain` walks records in order and reports the first break: a gap in sequence, a wrong previous hash, a wrong hash, a payload that is not canonical, an anchor that disagrees, or an anchor beyond the last record (truncation). See [ADR 4](adr/0004-a-hash-chained-audit-log-with-one-writer-and-daily-anchors.md).

`audit/writer.ts` holds the three operations around it:

- `appendEvents` drops events already stored or repeated in the batch (queues deliver at least once), links the rest to the head, and appends them in one D1 batch. If another writer took the next sequence number the insert fails and the queue redelivers.
- `writeAnchor` stores today's head in R2.
- `verifyWindow` verifies up to 1,000 records from a starting point and hands back where the next window starts, so a chain of any length is verified in bounded requests.

An audit event (`audit/event.ts`) holds who, which upstream, the era and revision, the JSON-RPC kind, method and id, the tool name, the argument names, a digest of the arguments, the decision, the reason, the status and the latency. Never the argument values.

## The control plane

`/api/audit/records`, `/api/audit/anchors` and `/api/audit/verify` need a token with the admin role (`portcullis:admin` by default, read from the `roles` claim). Records page by sequence number.

The CLI (`packages/cli`) runs `verify-audit` against that API or against exported files. Both call the same `verifyChain`, imported from the gateway package, so the offline check is the same code as the online one.

## Configuration

`config.ts` turns Worker variables into a typed `Config` or refuses to start; the Worker then answers 503 for every request. `APP_ENV` defaults to `production`, the strictest setting. It refuses: both or neither of `JWT_JWKS_URL` and `JWT_SECRET`; `JWT_SECRET` in production or shorter than 32 bytes; a non-https JWKS URL; non-https upstreams outside local; upstream names outside `[a-z][a-z0-9-]{0,31}`; a body limit outside 1 KiB to 16 MiB.

## Ports

`ports/audit.ts` defines `AuditStore`, `AnchorStore` and `AuditSink`. The Cloudflare adapters (D1, R2, Queues) are the only code that names platform types (rule 3 in [AGENTS.md](../AGENTS.md)); tests use in-memory stores with the same uniqueness guarantees, and the integration tests run the real adapters in workerd.
