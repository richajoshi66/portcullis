# 3. Never pass a client's token through; each upstream gets the gateway's own credential

Date: 2026-12-27. Status: accepted.

## Context

The agent authenticates to the gateway with a bearer token. The tempting shortcut is to forward that token to the MCP server behind it. The MCP authorization specification forbids this ("token passthrough") for good reason: the upstream cannot tell whether the token was meant for it, every upstream gains a token it could replay elsewhere, and the gateway stops being the place where access is decided.

## Options considered

1. **Pass the token through.** No configuration, and the confused-deputy problem above.
2. **Token exchange (RFC 8693) per request.** The right answer at scale, and it needs an authorization server that supports it, which a free-tier portfolio deployment does not have.
3. **A static credential per upstream, held by the gateway.** `UPSTREAM_<NAME>_TOKEN` is a Worker secret. The gateway validates the client's token for its own audience (the gateway's origin or the upstream's resource URI, per RFC 8707), strips it, and presents the upstream's credential.

## Decision

Option 3 now, with the forwarding code written so option 2 can replace the credential lookup later. The gateway is an OAuth protected resource: an unauthenticated request gets 401 with `WWW-Authenticate: Bearer resource_metadata=...` pointing at RFC 9728 metadata. Upstream answers of 401, 403 or a redirect become 502, so the client never sees, or is redirected by, the upstream's authentication.

Only allowlisted headers cross in either direction (`proxy/forward.ts`); cookies, forwarding headers and anything unknown are dropped.

## Consequences

- The upstream sees one identity, the gateway, so per-user authorization inside the upstream is lost. Per-user decisions move into the gateway's policy (milestone 2), which is the point.
- A leaked upstream credential works only against that upstream, and only from wherever it leaked to; rotating it is one secret.
- Algorithm confusion is closed by configuration: a deployment uses either a JWKS URL (RS256, ES256, EdDSA) or a shared HS256 secret (refused in production), never both.
