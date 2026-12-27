-- The tamper-evident audit chain: one row per recorded request, in order.
CREATE TABLE audit_chain (
  seq INTEGER PRIMARY KEY CHECK (seq >= 1),
  -- The queue may deliver an event twice; the second copy is refused here.
  event_id TEXT NOT NULL UNIQUE,
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash TEXT NOT NULL UNIQUE CHECK (length(hash) = 64),
  -- Canonical JSON (RFC 8785) of the event; the hash covers seq, prev_hash and payload.
  payload TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
