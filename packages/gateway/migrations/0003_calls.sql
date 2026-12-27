-- One row per call event, written in the same transaction as its chain record. A projection for
-- filtering the live feed: the chain stays the record of truth, and this table can be rebuilt
-- from it.
CREATE TABLE calls (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  at TEXT NOT NULL,
  principal TEXT NOT NULL,
  upstream TEXT NOT NULL,
  method TEXT,
  tool TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'rate_limited', 'reject')),
  reason TEXT,
  rule TEXT,
  policy_version INTEGER,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL
);

CREATE INDEX calls_by_decision ON calls (decision, seq);
CREATE INDEX calls_by_tool ON calls (tool, seq);
CREATE INDEX calls_by_principal ON calls (principal, seq);
