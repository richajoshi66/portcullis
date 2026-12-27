# 6. Learn tools from the lists agents receive, and refuse calls as tool errors

Date: 2026-12-27. Status: accepted; the catalog half is extended by [ADR 9](0009-pin-tools-on-first-sight-and-withhold-changes.md).

## Context

To check a call's arguments the gateway needs each tool's input schema, and to refuse "unknown" tools it needs to know which tools exist. MCP servers publish both through `tools/list`. The question is how the gateway obtains that list, and how a refusal reaches the model.

## Options considered for the catalog

1. **Schemas in the policy file.** Explicit, and a second copy of every schema to keep in step with the server.
2. **The gateway lists tools itself**, as its own MCP client, on a schedule or on demand. It sees what the server tells *the gateway*, which a hostile server can make differ from what it tells the agent, and a 2025-era server needs a full session handshake for it.
3. **Learn from the `tools/list` answers that pass through.** What the agent was shown is exactly what the gateway enforces. No extra round trips.

## Decision

Option 3. When an agent's `tools/list` succeeds, the gateway reads the answer (JSON, or an event stream read only until the answer arrives, since a 2025-era server may keep it open), records each tool with SHA-256 hashes of its schema and of its description, and hands the same bytes on. A `tools/call` for a tool not in the catalog is refused; one whose arguments fail the schema is refused. Both are recorded as `reject`.

Catalog hits are cached per isolate; misses always ask D1, so a tool listed through one isolate can be called through another at once.

## Options considered for refusals

1. **JSON-RPC errors** for everything. Clients surface them as exceptions, which many agent loops do not show the model, so the model retries blindly.
2. **Tool results with `isError: true`** for refused tool calls, with a sentence naming the rule and what to do. MCP 2025-11-25 asks servers to report input-validation failures this way so models can self-correct.

## Decision

Option 2 for `tools/call`. `resources/read` and `prompts/get` have no error-shaped result, so they get JSON-RPC errors with server-defined codes (-32050 denied, -32051 rate-limited) and HTTP 403 or 429. Refusals in the 2026-07-28 era carry `resultType: "complete"`, which that revision requires of every result; the official SDK client rejects results without it.

## Consequences

- An agent that calls tools without listing them first is refused until something lists through the gateway. The refusal says so.
- The last listing wins for now: a server that later widens a tool's schema widens what the gateway accepts. Pinning, quarantine and diffs (milestone 3) close this, using the hashes already recorded.
- Validation uses `@cfworker/json-schema`, which interprets schemas rather than generating code (Workers forbid `eval`). Its `pattern` keyword uses JavaScript regular expressions, so a hostile server's schema can make validation slow; the Workers CPU limit ends such a request. This is in the threat model.
