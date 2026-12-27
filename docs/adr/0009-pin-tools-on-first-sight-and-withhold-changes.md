# 9. Pin tools on first sight, and withhold changed ones from the agent

Date: 2026-12-27. Status: accepted.

## Context

A server can change a tool after an agent has started trusting it: widen its schema, or rewrite its description to carry instructions for the model (a "rug pull"). The description is the dangerous part. It reaches the model through every `tools/list` answer, so a rewritten description can steer the agent into misusing *other*, unchanged tools. Refusing calls to the changed tool alone does not stop that.

## Options considered

1. **The last listing wins** (milestone 2). Simple, and it lets any change through.
2. **Pin only the input schema.** It stops schema widening, but description changes still pass.
3. **Pin a hash of the whole listed object, and quarantine on any change.** Quarantine means refusing calls while still passing the new description on. The model still reads it.
4. **Pin a hash of the whole listed object, quarantine on any change, and withhold quarantined tools from the lists the agent receives.** The changed text never reaches the model until a person approves it.
5. **Require approval for every new tool**, not only changed ones. The strictest choice, but every new deployment then starts with nothing usable until someone approves each tool.

## Decision

Option 4: trust on first use.
- The first definition the gateway sees for a tool is pinned: the SHA-256 of the tool object in canonical JSON. That covers the name, title, description, both schemas and the annotations.
- A later definition with a different hash is stored as a version and quarantines the tool.
- A quarantined tool is left out of every `tools/list` answer the gateway passes on, in JSON or in an event stream, and calls to it are refused as `quarantined`.
- An administrator reads the versions through `GET /api/tools/{upstream}/{name}` and approves one by its hash with `POST /api/tools/{upstream}/{name}/approve`. The approval is recorded in the audit chain.
- Approving the pinned hash itself keeps the old definition. The tool becomes active again, but if the server keeps listing the change, the next list quarantines it again.

Several isolates may record lists at the same time, so a list is recorded in one D1 batch: store the new versions, pin the tools seen for the first time, quarantine the changed ones, and read the result back. The tools travel as one JSON array read by `json_each`, so the batch is four statements whatever the list's length. Inside it, a name listed twice with different definitions pins the first and is quarantined by the second.

## Consequences

- The first definition seen is trusted. A server that is already hostile on first contact gets its tools pinned. Option 5 would close that, at the cost of a slow start; it can be added as a setting.
- Any change quarantines, even a harmless reworded description. The review is one call.
- Another isolate's cached copy of a tool (`CACHE_SECONDS`) can still allow calls for up to that long after a quarantine. The isolate that saw the change withholds and refuses at once.
- If the catalog cannot be written, the agent gets an error instead of an unchecked list.
- Event streams are passed on re-encoded: the events before the answer, then the rewritten answer, each with its `id`. Comments and `retry:` fields are dropped, and the stream ends with the answer, as it already did in milestone 2.
- Annotations such as `readOnlyHint` are pinned, but they are still the server's claims. The gateway's own labels for tools come from the policy (milestone 3).
