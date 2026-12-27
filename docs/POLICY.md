# Writing policies

A policy decides what agents may do through the gateway. It is a YAML document with a default and an ordered list of rules; each rule's condition is written in [CEL](https://cel.dev), the expression language Kubernetes admission control and Google Cloud IAM use.

A worked example lives in [`packages/gateway/policies/starter.yaml`](../packages/gateway/policies/starter.yaml). The tests compile it and check the decisions its comments promise.

## Shape

```yaml
default: deny            # what happens when no rule matches: allow or deny

rules:
  - id: block-destructive-sql          # lowercase letters, digits, . _ -; unique
    description: Optional, for people.
    when: tool.name == "db.query" && args.sql.matches("(?i)\\b(drop|truncate|alter)\\b")
    then: deny                         # allow, deny or rate_limit
    message: Destructive SQL is not allowed.   # optional; shown to the agent on deny

  - id: search-budget
    when: tool.name.endsWith(".search")
    then: rate_limit
    limit: { requests: 60, per: 1m }   # per: seconds (s), minutes (m) or hours (h), up to 24h
    key: principal.subject             # optional CEL string naming the bucket; this is the default
```

Limits: 64 KiB of text, 200 rules, 2,000 characters per condition. YAML aliases are refused.

## What a rule decides

Policy decides requests that act on a named capability: `tools/call`, `resources/read` and `prompts/get`. Everything else (listing tools, `initialize`, `ping`, notifications) passes through, because it changes nothing and agents need it to work.

Rules run in order. **The first rule whose condition is true decides.** If none matches, `default` decides. Put refusals before the rules that open things up.

| `then` | Effect |
|---|---|
| `allow` | The call is forwarded. |
| `deny` | The call is refused. |
| `rate_limit` | The call is forwarded if its bucket has a token, refused if not. A bucket holds `requests` tokens and refills at `requests` per `per`, so bursts up to the limit are allowed and the long-run rate never exceeds it. |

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
| `tool.labels` | list of strings | Empty until milestone 3 |
| `args` | map | The tool's or prompt's arguments; empty for resources |

Arguments arrive as JSON, so numbers are CEL doubles and `args.limit <= 10` compares as you would expect. CEL's standard functions are available (`size`, `contains`, `startsWith`, `endsWith`, `matches` with RE2 syntax, `exists`, `all`, `exists_one`, `map`, `filter`, `has`), plus the strings extension (`lowerAscii`, `upperAscii`, `trim`, `replace`, `split`, `substring`, `indexOf`, `join`, `format`).

## Fail closed

- **A condition that errors denies the call**, whatever its rule would have decided. Reading a field that is absent is an error, so guard optional arguments with `has(args.x)`. CEL's `&&` and `||` absorb an error when the other side settles the answer: `tool.name == "db.query" && args.sql.matches(...)` is simply false for other tools.
- A condition that yields something other than a boolean denies too, as does a `key` that is not a string.
- **With no policy stored, every call is denied.** A fresh deployment needs a policy before agents can call tools.
- Unknown variables and functions are caught when the policy is saved, not when a call arrives: `principle.roles` or `args.sql.shout()` makes the save fail with the rule's path.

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

That is how MCP asks servers to report problems a model can correct. A refused `resources/read` or `prompts/get`, which have no result shape for errors, gets a JSON-RPC error: code `-32050` with HTTP 403 for a denial, `-32051` with HTTP 429 and `Retry-After` for a rate limit, and the deciding rule in `error.data.rule`.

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
