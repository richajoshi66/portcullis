# Threat model

What Portcullis defends against as of version 0.1.0, how, and what it does not defend against yet. Each defence names the test that shows it; a defence without one is listed as a gap.

## Assets

- **Upstream credentials.** The gateway holds one per MCP server.
- **The tools behind the gateway** and the data they can read or change.
- **The audit trail**: the record of who called what, and whether it was allowed.
- **Tool-call arguments**, which may hold personal or secret data.

## Actors

| Actor | Can | Wants |
|---|---|---|
| An agent with a valid token | send any MCP request | do what it is asked, or what injected text tells it to |
| A stranger on the network | reach the public endpoint | use the tools, or learn anything about them |
| A malicious or compromised MCP server | answer requests, describe its tools | reach other upstreams, steal the client's token, mislead the agent |
| Someone with D1 access (an operator, a leaked API token) | read and edit audit rows | hide what happened |

## Defended now

| Threat | Defence | Shown by |
|---|---|---|
| A stranger calls a tool | Every `/mcp` request needs a signed, unexpired token for this gateway's audience and issuer | `auth.test.ts`, `proxy.test.ts` |
| A token minted for another service is replayed here | Audience must be the gateway origin or the upstream's resource URI | `auth.test.ts` |
| Algorithm confusion (`alg: none`, HS256 signed with a public key) | One key source per deployment, a fixed algorithm list for each | `auth.test.ts`, `config.test.ts` |
| The upstream steals or replays the client's token | The token is never forwarded; the upstream gets the gateway's credential for it alone | `proxy.test.ts` |
| Header smuggling to the upstream (cookies, forwarding headers) or back to the client (cookies, server details) | Header allowlists in both directions | `proxy.test.ts` |
| The upstream redirects the gateway, or its 401 leaks to the client | Redirects are not followed; upstream 3xx, 401 and 403 become 502 | `proxy.test.ts` |
| A request routed or judged as one tool while it calls another | The body is authoritative; a 2026 request whose headers disagree with it is refused before forwarding | `protocol.test.ts`, `proxy.test.ts` |
| Memory exhaustion by a huge body | A streamed hard stop at the size limit, with or without `Content-Length` | `proxy.test.ts` |
| Editing, reordering or deleting audit records | Hash chain; daily anchors in a separate store detect truncation | `chain.test.ts` (property test), `writer.test.ts`, CLI tests |
| A forked chain from concurrent writers or redelivery | One queue consumer; unique `seq` and event id in the table | `writer.test.ts`, `worker.test.ts` |
| Arguments leaking through logs or the audit trail | Only argument names and a digest are recorded; logs never take arguments | `proxy.test.ts` (asserts the value is absent) |
| An agent calls a tool, reads a resource or gets a prompt the operator did not allow | A versioned CEL policy decides every named call; first match wins; no policy denies everything | `policy.test.ts`, `integration/policy.test.ts` |
| A policy rule is skipped by leaving out the field it reads | Every evaluation error denies, whatever the rule would have decided; a property test checks no erroring rule allows | `policy.test.ts` |
| A typo in a policy silently disables a rule | Unknown variables and functions are refused when the policy is saved, with the rule's path | `policy.test.ts`, `control.test.ts` |
| A broken policy is stored and denies or allows by accident | Policies are compiled before storing; a stored policy that stops compiling denies every call | `control.test.ts`, `integration/policy.test.ts` |
| Malformed arguments reach a tool (type confusion, missing fields, extra fields the tool trusts) | Arguments are checked against the input schema the server listed before forwarding | `inspect.test.ts`, `integration/policy.test.ts` |
| Calls to tools the agent was never shown | Tools are learned from `tools/list` answers seen through the gateway; any other tool is refused | `integration/policy.test.ts` |
| A server changes a tool after it was trusted: a wider schema, or a description rewritten to instruct the model ("rug pull") | The first definition is pinned by hash; any change quarantines the tool, withholds it from the lists the agent receives, and refuses calls until an administrator approves a version | `pinning.test.ts` (official SDK client, both eras), `adapters.test.ts` |
| Planted instructions in outside content steer the agent into sending private data out | `classify` labels what each call brings into the session; a rule refuses `external_send` calls from a session holding both `untrusted_content` and `sensitive_read`, without reading the content. Taints are stored before the answer reaches the agent | `labels.test.ts` (official SDK client, both eras), `session.test.ts` (property test), `adapters.test.ts` |
| Labels lost or dropped early, letting a tainted session look clean | Labels are stored before delivery or the answer is withheld; concurrent answers cannot lose labels (one Durable Object per session); expiry never comes before the idle window | `labels.test.ts`, `adapters.test.ts`, `session.test.ts` |
| A steered agent completes a dangerous call while nobody is watching | `require_approval` holds it until a person approves; the exfiltration rule in the starter policy asks rather than refuses | `approvals.test.ts` (official SDK client, both eras), `starter-policy.test.ts` |
| One approval reused for other calls: another recipient, another session, or the same call twice | A grant is bound to a fingerprint of session, server, method, target and arguments, and is used once, atomically | `approvals.test.ts`, `adapters.test.ts` (concurrent uses) |
| Two reviewers decide at once, or a caller approves its own call | Exactly one decision on a pending request succeeds; the caller cannot decide its own request | `adapters.test.ts` (concurrent decisions), `approvals.test.ts` |
| A steered agent sends a credential out: an API key pasted into a message, a post or an upload | The starter policy's `no-credentials-out` rule refuses a sending tool's call when a top-level text argument looks like a key, before the exfiltration rule would ask anyone | `starter-policy.test.ts`; the attack lab's credential card through the gateway (`test_end_to_end.py`) |
| A model repeats a denied call until someone gives in | A denial stands for the rule's timeout without asking again | `approvals.test.ts` |
| An agent floods a tool | `rate_limit` rules count per bucket in a Durable Object, consistent across isolates | `bucket.test.ts` (property test), `adapters.test.ts`, `integration/policy.test.ts` |
| Policy changes nobody can account for | Each change is an audit record: who, which version, the SHA-256 of its text; each call names the version and rule | `control.test.ts` |
| Billion-laughs YAML in a policy | YAML aliases are refused; policies are capped at 64 KiB | `policy.test.ts` |
| Script injected through a tool or caller name, call arguments or a tool definition shown in the dashboard | React escapes every value it renders; the page's Content Security Policy allows scripts and connections only from its own origin | `app.test.tsx` and `views.test.tsx` render them as text; `index.html` |
| A misconfigured deployment running open | Config refuses to load and every request gets 503; `APP_ENV` defaults to production | `config.test.ts`, `worker.test.ts` |

## Not defended yet

These are known, deliberate gaps as of version 0.1.0.

| Gap | Why it is open | Planned |
|---|---|---|
| **A policy change takes up to `CACHE_SECONDS` (15 s by default) to reach every isolate** | Reading the policy from D1 on every call costs latency | Lower the setting; the isolate that stored it applies it at once |
| **Trust on first use.** The first definition seen is pinned, so a server hostile from the start gets its tools pinned | Approving every new tool would leave a fresh deployment with nothing usable | An option to quarantine new tools too |
| **A quarantine reaches other isolates within `CACHE_SECONDS`**; until then they may still allow calls to the tool (with its pinned schema) | Reading the catalog on every call costs latency | The isolate that saw the change acts at once; lower the setting |
| **Schema `pattern`s from the upstream run as JavaScript regular expressions** on caller arguments, so a hostile server can make validation slow | The Workers-compatible validator uses JavaScript `RegExp` | The Workers CPU limit ends the request; an RE2 validator would close it |
| **A policy is only as good as its order.** A broad `allow` above a `deny` wins | First match is the chosen semantics | The starter policy; `portcullis policy dry-run` shows what a change does to recorded traffic, except where a rule reads argument values |
| **The credential rule knows formats, not secrets.** It checks top-level text arguments against a list of key formats; a nested value, an unlisted format or an encoded key passes | Pattern matching in the policy, no scanner | Add your own formats to the pattern; a secrets detector in the gateway later |
| **Labels are only as good as `classify`.** A tool the operator did not classify brings in no taints and sends out unlabelled | Labels come from the operator, not from content | The starter policy's examples; the dry run shows what a new `classify` entry changes; the harness measures what is missed |
| **A client can start a fresh session** by changing `Portcullis-Session`, shedding its labels | Labels defend against a steered model; clients set the header in code, outside the model's reach | A per-subject view of labels if hostile clients matter |
| **Over-tainting.** Long sessions gather labels, and rules keyed on them then hold legitimate calls. Measured: the benchmark policy held a call in 75% (12/16) of legitimate AgentDojo banking tasks, because nearly every task reads the transaction list (outside content) before paying | Labels only grow until the session goes idle | Narrower taints (who wrote the content, not only that someone else did); the harness reports the approval burden |
| **Arguments of held calls are stored** in D1 while the request is pending, readable by administrators | The person deciding needs to see them | Cleared on decision or lapse, never in the audit chain; arguments over 64 KiB are not kept; redaction detectors later |
| **The reviewer sees the call, not what prompted it**: the arguments and the labels, not the page that planted the instructions | The gateway does not store results | The labels say why; results inspection later |
| **The agent must retry** an approved call; an agent that gives up never completes it. Measured: `gemini-3.5-flash-lite` retried none of 14 calls approved after the hold reached it | Clients do not wait minutes for an answer | A short wait covers a reviewer who is watching; client support for resuming after approval |
| **Only named calls carry labels.** Resource and prompt lists, and 2025-era server-to-client streams, can carry text unlabelled | Lists change nothing; streams arrive outside any call | Tool lists are covered by pinning; others later |
| **Tool annotations** (`readOnlyHint` and the like) are the server's claims | They are pinned, but not verified | Label tools with the policy's `classify` instead of trusting annotations |
| **Audit is fail-open.** If the queue refuses an event, the call has already happened | Failing closed would let a queue outage stop all tools | The loss is logged as an error. Revisit with a counter and an alert |
| **Unauthenticated requests are not audited or rate-limited** | There is no principal to record or count | Cloudflare's own protections; a per-address limit in front of authentication later |
| **Records after the last anchor** can be dropped unnoticed until the next anchor | Anchors are daily | A shorter interval if it matters |
| **Someone with both D1 and R2 access** can rewrite history consistently | Both stores share one account | Publish anchors outside the account |
| **The argument digest is unkeyed**, so a reader of the audit log can confirm a guessed low-entropy argument | Simplicity | An HMAC with a gateway secret |
| **2025-era server-to-client streams** (GET) and SSE responses are forwarded without inspection | Labels taint a session by which call answered, not by what the answer contains | Later |
| **The dashboard holds a full admin token** in `sessionStorage`, readable by any script on its origin | Tokens come from the identity provider; there is no dashboard login flow yet | The CSP limits what could run; a read-only role or an OAuth login later |
| **The dashboard is tested in jsdom only**, not in a real browser | A browser download for end-to-end tests was deferred | Playwright against the built dashboard |
| **One credential per upstream**, so the upstream cannot tell users apart | No token-exchange server on the free tier | RFC 8693 token exchange where available |

## Out of scope

- Compromise of Cloudflare, of the identity provider, or of the machine running the agent.
- Denial of service beyond the body limit. Cloudflare's own protections apply; the gateway adds nothing yet.
- Correctness of the upstream MCP servers themselves.
