# 8. A live feed by polling a calls projection

Date: 2026-12-27. Status: accepted.

## Context

The dashboard shows calls as they happen, filterable by decision, tool and caller. The record of every call already exists: the audit chain in D1. But each record's payload is canonical JSON inside one text column, so filtering it means reading and parsing every row. And events reach the chain through a queue that batches for up to 2 seconds, so nothing can be shown sooner than that, whatever the transport.

## Options considered

1. **Push over WebSockets from a Durable Object.** The queue consumer tells one object about each appended batch and the object broadcasts to connected dashboards. The lowest latency, but it adds a second consumer of every batch, a connection lifecycle, and the question of what a dashboard missed while disconnected, which still needs a read API.
2. **Server-sent events from the Worker.** One request held open per dashboard, with the Worker polling D1 on its behalf. The same work as client polling, moved into a request that a Worker would hold for minutes.
3. **Poll the chain table.** No new table, but every filter parses every payload.
4. **Poll a projection.** The writer that appends a call to the chain also writes one row to a `calls` table, in the same D1 batch, with indexed columns for the filters. The dashboard asks for everything after the newest `seq` it holds.

## Decision

Option 4. A projection written in the chain's own batch cannot disagree with the chain: both rows land or neither does. The chain stays the record of truth, so the table could be rebuilt from it if it were ever lost; no command does that yet. The `seq` cursor makes each poll cheap and exact: no call is shown twice or skipped, and a dashboard that was paused or hidden catches up with one request.

The dashboard polls every 2 seconds, not at all while its tab is hidden, and keeps at most 500 rows. A call takes about 2 to 4 seconds to appear: up to 2 seconds in the queue, then up to 2 more before the next poll.

## Consequences

- One extra D1 row written per call, within the same batch as before (no extra write request).
- An open dashboard makes one read every 2 seconds, about 43,000 a day if it stays open all day, well inside the free plan's daily reads.
- Policy events are not in the projection; they stay in the chain only.
- Push remains possible later without changing the read API, which a reconnecting client would still need.
