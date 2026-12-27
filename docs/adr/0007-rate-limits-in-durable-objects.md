# 7. Rate limits as token buckets in Durable Objects

Date: 2026-12-27. Status: accepted.

## Context

A `rate_limit` rule must count calls consistently: an agent spread across many Worker isolates and locations must not get the limit once per isolate.

## Options considered

1. **Per-isolate counters.** Free and fast, and wrong: the effective limit grows with the number of isolates.
2. **Cloudflare's Rate Limiting binding.** Cheap and built for this, but its counters are per location and approximate, and periods are fixed at 10 or 60 seconds; policies need hours.
3. **Counters in D1.** Consistent, and a write per call against the free plan's daily write cap.
4. **A Durable Object per bucket.** One object per (rule, key) holds a token bucket. An object runs one request at a time and its storage calls are atomic between awaits, so take-and-store cannot interleave; every isolate everywhere talks to the same object.

## Decision

Option 4. The bucket arithmetic is pure (`policy/bucket.ts`): it takes the time as an argument, refills continuously, never exceeds the limit, and refills nothing if the clock steps backwards. A property test checks that no sequence of calls is admitted beyond the limit plus what the elapsed time refills. The object (`ports/cloudflare/rate-limiter.ts`) only loads, calls it and stores. Retry times are computed as `(1 − tokens) × period ÷ requests` rather than through the reciprocal of the rate, which made an hourly limit report 3601 seconds.

The bucket key defaults to the caller's subject and can be any CEL string expression, such as `principal.subject + "/" + tool.name`.

## Consequences

- A rate-limited call costs one Durable Object request (the free plan allows 100,000 a day). Calls not matched by a `rate_limit` rule cost nothing.
- Buckets persist across policy versions: editing a rule's limit keeps its current tokens. Renaming the rule starts a fresh bucket.
- Objects for idle keys are never deleted yet; each holds a few bytes.
