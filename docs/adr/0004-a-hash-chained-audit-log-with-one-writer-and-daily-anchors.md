# 4. A hash-chained audit log with one writer and daily anchors

Date: 2026-12-27. Status: accepted.

## Context

The gateway's audit trail must answer "what did this agent call, and was it allowed?" after the fact, and must show whether anyone edited the answer. Workers run many instances at once, so whatever links records together must not fork under concurrency. The free tier rules out a managed ledger.

## Options considered

1. **Plain rows in D1.** Anyone with database access can edit history unnoticed.
2. **A chain written directly from each request.** Every request would need the current head, so concurrent requests would race for the next sequence number, and the request path would wait on a write.
3. **A Durable Object as the single writer.** Correct, and it puts a round trip to one object in every request.
4. **A queue to one consumer.** Requests send the event to a Cloudflare Queue in the background (`waitUntil`) and answer immediately. One consumer (`max_concurrency` 1) appends each batch to D1 in one transaction. The table refuses a repeated `seq` or event id, so a second writer or a redelivered batch fails instead of forking.

## Decision

Option 4. Each record's hash is `sha256(seq + "\n" + prevHash + "\n" + payload)`, where the payload is RFC 8785 canonical JSON and the first record follows 64 zeros. Changing any field, reordering, or deleting from the middle breaks the chain at that record.

Deleting from the end leaves a valid shorter chain, so a cron job writes a daily anchor (date, sequence number, hash of the head) to R2, a separate store with separate credentials. Verification checks every anchor against the chain, and reports an anchor past the head as truncation.

Records store argument names and a SHA-256 digest of the canonical arguments, never the values. Verification runs in the control API in windows of up to 1,000 records, or offline: `portcullis verify-audit --file` needs no access to the gateway at all.

## Consequences

- Audit is fail-open: if the queue rejects an event, the request has already been answered; the loss is logged as an error, never silent. Failing closed would let a queue outage stop all tool calls. This is in the threat model.
- Anchors prove the past only up to the last anchor; records after it can still be dropped unnoticed until the next one. A shorter interval costs one R2 write each.
- Someone who controls both D1 and R2 can rewrite everything consistently. Publishing anchors somewhere public (a git repository, a transparency log) closes that and is left for later.
- The argument digest is unkeyed, so a reader of the audit log can confirm a guessed low-entropy argument (`{"confirm": true}`). A keyed digest (HMAC with a gateway secret) is the fix if that matters.
