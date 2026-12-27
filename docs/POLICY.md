# Writing policies

A policy decides what agents may do through the gateway. It is a YAML document with a default, an ordered list of rules and, optionally, `classify` entries that label calls. Each condition is written in [CEL](https://cel.dev), the expression language Kubernetes admission control and Google Cloud IAM use.

A worked example lives in [`packages/gateway/policies/starter.yaml`](../packages/gateway/policies/starter.yaml). The tests compile it and check the decisions its comments promise.

## Shape

```yaml
default: deny            # what happens when no rule matches: allow or deny

rules:
  - id: block-destructive-sql          # lowercase letters, digits, . _ -; unique
    description: Optional, for people.
    when: tool.name == "db.query" && args.sql.matches("(?i)\\b(drop|truncate|alter)\\b")
    then: deny                         # allow, deny, rate_limit or require_approval
    message: Destructive SQL is not allowed.   # optional; shown to the agent on deny

  - id: search-budget
    when: tool.name.endsWith(".search")
    then: rate_limit
    limit: { requests: 60, per: 1m }   # per: seconds (s), minutes (m) or hours (h), up to 24h
    key: principal.subject             # optional CEL string naming the bucket; this is the default

  - id: payments-need-a-human
    when: tool.name == "payments.send"
    then: require_approval
    timeout: 10m                       # optional, up to 24h; 10m by default

classify:                              # optional; see "Labels and sessions"
  - id: web-is-untrusted
    when: tool.name.startsWith("web.")
    taints: [untrusted_content]        # added to the session once the server answers
  - id: mail-sends-out
    when: tool.name == "mail.send"
    labels: [external_send]            # describe the call itself
```

Limits: 64 KiB of text, 200 rules, 200 classify entries, 16 labels per entry, 2,000 characters per condition. Labels are lowercase letters, digits and `_`, starting with a letter. YAML aliases are refused.

## What a rule decides

Policy decides requests that act on a named capability: `tools/call`, `resources/read` and `prompts/get`. Everything else (listing tools, `initialize`, `ping`, notifications) passes through, because it changes nothing and agents need it to work.

Rules run in order. **The first rule whose condition is true decides.** If none matches, `default` decides. Put refusals before the rules that open things up.

| `then` | Effect |
|---|---|
| `allow` | The call is forwarded. |
| `deny` | The call is refused. |
| `rate_limit` | The call is forwarded if its bucket has a token, refused if not. A bucket holds `requests` tokens and refills at `requests` per `per`, so bursts up to the limit are allowed and the long-run rate never exceeds it. |
| `require_approval` | The call goes through only if a person approves it. See "Approvals" below. |

A rate-limited call is not counted against later rules: the `rate_limit` rule decided it.

## What a condition can see

| Variable | Type | Value |
|---|---|---|
| `principal.subject` | string | The `sub` claim of the caller's token |
| `principal.roles` | list of strings | The `roles` claim |
| `upstream` | string | The upstream's name, from `/mcp/{upstream}` |
| `method` | string | `tools/call`, `resources/read` or `prompts/get` |
| `target` | string | The tool name, the resource URI or the prompt name |
| `tool.name` | string | The tool name for `tools/call`; empty otherwise |
| `tool.labels` | list of strings | The call's labels from `classify`, for every named call (tool or not) |
| `args` | map | The tool's or prompt's arguments; empty for resources |
| `session.labels` | list of strings | The labels the caller's session has gathered; rules only, not `classify` |

Arguments arrive as JSON, so numbers are CEL doubles and `args.limit <= 10` compares as you would expect. CEL's standard functions are available (`size`, `contains`, `startsWith`, `endsWith`, `matches` with RE2 syntax, `exists`, `all`, `exists_one`, `map`, `filter`, `has`), plus the strings extension (`lowerAscii`, `upperAscii`, `trim`, `replace`, `split`, `substring`, `indexOf`, `join`, `format`).

## Fail closed

- **A condition that errors denies the call**, whatever its rule would have decided. Reading a field that is absent is an error, so guard optional arguments with `has(args.x)`. CEL's `&&` and `||` absorb an error when the other side settles the answer: `tool.name == "db.query" && args.sql.matches(...)` is simply false for other tools.
- A condition that yields something other than a boolean denies too, as does a `key` that is not a string.
- **A classify entry that errors denies the call**, and so does a session whose labels cannot be read.
- **With no policy stored, every call is denied.** A fresh deployment needs a policy before agents can call tools.
- Unknown variables and functions are caught when the policy is saved, not when a call arrives: `principle.roles` or `args.sql.shout()` makes the save fail with the rule's path.

## Labels and sessions

Some calls are dangerous because of what came before them. A session that has read a web page (which may carry planted instructions) and private notes should not be able to send data out, whatever the page said. Labels let a rule say exactly that:

```yaml
rules:
  - id: exfiltration-needs-a-human
    when: >
      "external_send" in tool.labels &&
      "untrusted_content" in session.labels && "sensitive_read" in session.labels
    then: deny
```

**Classify.** Before the rules run, every `classify` entry is evaluated, and every entry whose condition is true applies. Classify is not first-match like rules. Its conditions can use everything a rule can, except `session`, and `tool` has only its name there. An entry contributes:

- `labels`: what the call is, such as `external_send`. Rules see them as `tool.labels`.
- `taints`: what the call's answer brings into the session, such as `untrusted_content` or `sensitive_read`. They are added to the session **once the server has answered, before any of the answer reaches the agent**, so every later call is decided with them in force. If they cannot be stored, the answer is withheld.

If a classify condition errors, the call is denied: a missing label could be the one a deny rule looks for.

**Sessions.** A session is the caller's token subject plus the value of the `Portcullis-Session` request header, if the client sends one (1 to 128 letters, digits, `.`, `_`, `:` or `-`). Clients that run several conversations should send one id per conversation. Without the header, all of a caller's calls share one session, so labels from one conversation affect the others, which is the safe direction. A session's labels only grow, and they all end once it has gone `SESSION_IDLE_SECONDS` without a call (3600 by default; labels may last up to a minute longer, never shorter). If the labels cannot be read, the call is denied.

Every call's audit record holds its session id, its labels, the session's labels when it was decided, and the taints its answer added. See [ADR 10](adr/0010-session-labels-taint-before-deliver.md).

## Approvals

A `require_approval` rule holds the call and asks a person. The gateway records an approval request for that exact call: same session, server, method, target and arguments. It waits up to `APPROVAL_WAIT_SECONDS` (20 by default) in case someone decides at once. If nobody does, the agent is told:

```text
Portcullis is holding this call for a person to approve (rule "payments-need-a-human"). Approval request ap_… is open until 09:10 UTC. Once it is approved, make exactly the same call again in this session; it will go through once.
```

- **Approved:** the next identical call in the session goes through, once. The grant stands for `timeout` after the decision.
- **Denied:** identical calls are refused for `timeout` without asking again, and the person's note is shown to the agent.
- **Undecided:** the request lapses after `timeout`. The next identical call opens a new one.

People decide through the admin API, or in the dashboard:

```sh
curl https://gateway.example/api/approvals -H "Authorization: Bearer $ADMIN_TOKEN"     # pending requests
curl -X POST https://gateway.example/api/approvals/ap_… -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"decision": "approve", "note": "expected"}'
```

A request shows the arguments, the rule and its message, the call's labels and the session's. Its arguments are kept only until it is decided or lapses. Nobody can decide on their own call (403 with the problem code `own_call`). If two people decide at once, the first wins and the other gets 409. The dashboard's Approvals view is the inbox for these requests. Each decision is an audit record. See [ADR 11](adr/0011-approvals-as-single-use-grants.md).

## Before policy: the tool catalog and schemas

For `tools/call`, two checks run before any rule:

1. **The tool must be known and not quarantined.** The gateway learns each upstream's tools from the `tools/list` answers agents receive through it, and pins the first definition of each. A tool that was never listed through the gateway is refused, and so is one whose definition changed until an administrator approves the change ([ADR 9](adr/0009-pin-tools-on-first-sight-and-withhold-changes.md)).
2. **The arguments must match the tool's input schema**, as its pinned definition gives it.

Either failure is recorded as `reject`, not `deny`: the call was malformed, not forbidden.

## What the agent sees

A refused `tools/call` comes back as a normal tool result with `isError: true` and a sentence the model can act on:

```text
Portcullis denied this call (rule "block-destructive-sql"): Destructive SQL is not allowed.
Portcullis rate-limited this call (rule "search-budget"). Try again in 12 s.
The arguments do not match the input schema of "notes.search": /query: Instance type "number" is invalid. Expected "string".
```

That is how MCP asks servers to report problems a model can correct. A refused `resources/read` or `prompts/get`, which have no result shape for errors, gets a JSON-RPC error: code `-32050` with HTTP 403 for a denial, `-32051` with HTTP 429 and `Retry-After` for a rate limit, `-32052` with HTTP 403 for a call held for approval, the deciding rule in `error.data.rule`, and the approval request in `error.data.approval`.

## Changing the policy

```sh
curl -X PUT https://gateway.example/api/policies \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/yaml" \
  --data-binary @policy.yaml
```

The gateway compiles the policy before storing it. A policy with problems is refused with 422 and every problem's path and message; nothing is stored. A policy that compiles becomes the next version, is recorded in the audit chain (who, which version, the SHA-256 of its text), and takes effect at once on the isolate that stored it. Other isolates pick it up when their cached copy expires: within `CACHE_SECONDS`, 15 by default.

`GET /api/policies` returns the version in force with its source.

Every call's audit record names the policy version and the rule that decided it.

## Trying a policy on recorded traffic

Before you `PUT` a candidate, see what it would decide differently on calls the gateway has already decided:

```sh
node packages/cli/src/main.ts policy dry-run --policy candidate.yaml --file records.jsonl --roles roles.json
PORTCULLIS_TOKEN=... node packages/cli/src/main.ts policy dry-run --policy candidate.yaml \
  --url https://gateway.example --roles roles.json --fail-on-change
```

`records.jsonl` is the audit trail as `GET /api/audit/records` returns it, one record per line. `roles.json` maps each caller to its roles, because the audit trail does not keep them: `{"agent-1": ["agent"]}`. The candidate is compiled and evaluated by the gateway's own code, on your machine.

The report counts the calls, how many would change, and how many cannot be told. A matrix shows recorded decisions against the candidate's, and the first 20 differences are listed with the rule that decided each one. Sessions are replayed with the candidate's own `classify` taints, so a changed taint shows up in the calls that follow.

The audit trail keeps argument names, never their values. If deciding a call that had arguments needs `args`, including `has(args.x)`, the call is **undecidable**, and the report names the entry or rule that read them. It is not guessed. A call that went through an approval request counts as `held`, whatever the person decided. A rate-limit rule shows as `rate_limit`, without simulating buckets. Exit codes: 0, or 1 with `--fail-on-change` when anything would change or cannot be told, and 2 when the command could not run. See [ADR 13](adr/0013-dry-run-policies-locally-and-refuse-to-guess-arguments.md).
