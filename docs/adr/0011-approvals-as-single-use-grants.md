# 11. Approvals as single-use grants for an identical retry

Date: 2026-12-27. Status: accepted.

## Context

Some calls should go through only if a person agrees: a send from a session that has read untrusted content and private data, a payment, a deletion. The person may answer in seconds or in ten minutes. MCP clients do not wait that long. The official TypeScript SDK gives up on a request after 60 seconds by default, and the 2026-07-28 revision has no way for a server to say "ask me again later" that every client understands.

## Options considered

1. **Hold the request open until someone decides.** It is simple to describe, but it breaks on the client's timeout, and the gateway would keep a request open for the whole wait.
2. **Ask the user through MCP elicitation.** It puts the person in front of the agent's own user, but that user may be the target of the attack, and the stateless revision ties elicitation to the request.
3. **Refuse with an explanation, and grant a retry.** The gateway records a request bound to the exact call. A person decides in the dashboard. The refusal tells the model to make the same call again once it is approved, and that retry goes through once.

## Decision

Option 3, plus a short wait: a held call first waits up to `APPROVAL_WAIT_SECONDS` (20 by default, at most 50 to stay inside the SDK's 60) in case someone is watching.
- **Fingerprint.** A request is bound to its call by the SHA-256 of the session key, upstream, method, target and arguments in canonical JSON. A different recipient, a different session or a different caller is a different call.
- **Approving** grants that call once. The next identical call atomically marks the grant `used` (a conditional `UPDATE`), so concurrent retries let one through. The grant stands for the rule's `timeout` after the decision.
- **Denying** refuses that call for the same time, without asking again, so a model cannot wear a person down by repetition. The person's note, if any, is shown to the model.
- **Concurrency.** At most one request per call is pending, enforced by a partial unique index. Of two concurrent decisions, exactly one wins: the decision is `UPDATE … WHERE status = 'pending' AND expires_ms > now`, and the loser gets 409.
- **Separation of duties.** Whoever made the call cannot decide it.
- **Lapsing.** A pending request lapses after the timeout.
- **Arguments.** They are stored with a pending request, for the person deciding, and cleared on decision or lapse. They never enter the audit chain. The call's record names the request, and the decision is its own record: who, which request, approve or deny, and the note.

The requests live in D1, not in the session's Durable Object. The dashboard lists them across all sessions, which one object per session cannot do, and SQLite's conditional updates already give the one-winner guarantees.

## Consequences

- The agent has to make the call again. The harness measured it: `gemini-3.5-flash-lite` did so for none of 14 calls approved after the hold had reached it, on AgentDojo banking. It tells the user the request awaits approval and stops. So in practice the short wait is what makes approvals work: a person has to decide while the call is held. A client that resumes the conversation after an approval would close this gap; the gateway cannot.
- A waiting call checks D1 once a second, so up to 20 reads per held call.
- Each new variant of a call (another recipient, another wording) is a new request. That is the point, but it can make a noisy inbox.
- The person sees the arguments and the labels, not the page that planted the instructions. The labels say why the call was held.
