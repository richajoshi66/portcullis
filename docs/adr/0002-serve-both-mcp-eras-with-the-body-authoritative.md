# 2. Serve both MCP eras, with the body authoritative and headers checked against it

Date: 2026-12-27. Status: accepted.

## Context

The MCP revision of 2026-07-28 made the protocol stateless: no `initialize` handshake, no session id, and routing headers (`Mcp-Method`, `Mcp-Name`, `MCP-Protocol-Version`) that let infrastructure route a request without parsing it. The revision a request claims travels in `params._meta`.

Two facts shaped the decision, both checked against real traffic from the official TypeScript SDK (2.6.0), not only the specification:

- The SDK's client and server still default to the 2025-11-25 revision: `initialize`, a session id, a GET event stream and SSE responses. A 2026 conversation needs both sides to opt in. Most deployed servers and agents will speak the older revision for a while.
- Routing headers are a convenience for infrastructure, and a liability for a policy point. If the gateway judged `Mcp-Name: notes.search` while the body called `notes.delete`, an attacker would pick which one each layer reads.

## Options considered

1. **2026 only.** Simplest, and it would refuse the SDK's default behaviour today.
2. **Judge by headers when present.** Fast, and it opens exactly the confusion above.
3. **Both eras; always parse the body; on 2026 requests require the headers to match the body.** A mismatch is refused with -32020 (HTTP 400) before it reaches the upstream. 2025-era requests are proxied with `Mcp-Session-Id` passed through as an opaque value, plus the GET stream and DELETE session end.

## Decision

Option 3. `protocol/mcp.ts` classifies each message by era and checks it; policy (milestone 2) will read only the parsed body. Accepted revisions: 2026-07-28, and 2025-11-25, 2025-06-18 and 2025-03-26 (one transport family). 2024-11-05 used a different transport and is refused. JSON-RPC batches are refused: no supported revision allows them, and one policy decision per HTTP request keeps the audit trail one-to-one.

## Consequences

- Every request is parsed, which costs a little latency and caps bodies (1 MiB by default, streamed with a hard stop).
- The GET event stream of the 2025 era carries server-to-client messages the gateway forwards but does not yet inspect. That is listed as an open risk in the threat model.
- When 2025-era traffic fades, the legacy branch can be deleted without touching the policy engine.
