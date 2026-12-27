# 10. Session labels: classify calls, taint before deliver

Date: 2026-12-27. Status: accepted.

## Context

The most damaging attack on an agent with tools needs no broken tool. The agent reads outside content with instructions planted in it, reads private data, and then sends that data out because the planted text told it to. Each call is allowed on its own. What makes the third call dangerous is what the session read before it, and the gateway can see that without understanding the planted text at all.

That needs three things: labels for what each call is and what its answer brings in, a session to hold labels across calls on a protocol whose 2026 revision has no sessions, and a guarantee that labels are in force before the content that earned them can steer the model.

## Options considered

**Where labels come from**
1. **The server's tool annotations** (`readOnlyHint`, `openWorldHint`). Free, and they are the server's own claims about itself.
2. **A detector over results** (a model or patterns that spot instructions). It misses things, and it is the attacker's text deciding the label.
3. **The operator's policy.** `classify` entries in CEL label calls by upstream, tool and arguments. The labels are as good as the operator's entries, and nothing in them depends on content.

**What identifies a session**
1. **The 2025 `Mcp-Session-Id`.** The upstream issues it, so it differs per server, and labels must cross servers: read from the web server, send through the mail server.
2. **The token subject alone.** Simple. It over-taints a caller running several conversations, which is the safe direction.
3. **The token subject plus a client-chosen `Portcullis-Session` value.** It falls back to option 2 when the header is absent.

**When labels are added**
1. **When the call is allowed**, before forwarding. This taints even when the call fails, and the order is easy to reason about. But it also taints for calls whose answer never comes.
2. **After the answer has been delivered.** The model may act on the content before the label exists.
3. **When the upstream has answered, before any of the answer is passed on.**

## Decision

- **Labels from the policy** (option 3): `classify` entries in the policy document. All matching entries apply. `labels` describe the call and rules see them as `tool.labels`. `taints` join the session and rules see them as `session.labels`. A classify condition cannot read the session, so what a call is never depends on what came before it. If any entry errors, the call is denied, because a missing label could be the one a deny rule looks for.
- **Sessions keyed by subject plus `Portcullis-Session`** (option 3). Without the header, all of a subject's calls share one session.
- **Taint before deliver** (option 3). The taints are stored once the upstream answers (any status), and only then is the answer handed on. A streamed answer is handed on only after its taints are stored, so no byte of it precedes them. If the store fails, the answer is withheld with a 502 and the record says `taint-failed`.

Why this ordering is enough: the model can only be steered by content it has received. A call the content inspires therefore arrives after the content did, which is after its taints were stored, and every call reads the session's labels before it is decided. Calls the model issued in the same turn as the read were chosen before it saw the answer.

**State.** Labels live in a Durable Object per session. One object serves every isolate, handles one request at a time, and its storage calls are atomic between awaits, so concurrent answers cannot lose each other's labels. The label arithmetic is pure (`policy/session.ts`).
- Labels only grow while the session is in use, and all of them end once it has been idle for `SESSION_IDLE_SECONDS` (one hour by default).
- To avoid a storage write on every call, the time of last use is stored only when it has moved by a minute. Expiry allows for that lag, so labels are never dropped early, only up to a minute late. A property test checks that no label disappears while calls keep coming within the window.
- An alarm deletes an expired session's storage.

If the labels cannot be read, the call is denied.

## Consequences

- Every named call costs one Durable Object request to read the labels. A call with taints costs a second one, to store them. The free plan allows 100,000 requests a day.
- **Over-tainting.** Long sessions gather labels, and the exfiltration rule then stops sends that were legitimate. The harness (milestone 4) reports this as the approval burden, and approvals (milestone 3c) turn the hard stop into a question for a person.
- **The labels defend against a steered model, not a hostile client.** A client that holds a token can start a fresh session by changing `Portcullis-Session`. Clients set that header in code, out of the model's reach.
- Only named calls carry labels. List answers can carry text too (descriptions of resources and prompts). For tools, pinning covers that.
- 2025-era server-to-client streams (GET) pass through without labels.
