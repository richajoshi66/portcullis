-- The calls projection gains the `held` decision. SQLite cannot change a CHECK constraint in
-- place, so the table is rebuilt with its rows.
CREATE TABLE calls_next (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  at TEXT NOT NULL,
  principal TEXT NOT NULL,
  upstream TEXT NOT NULL,
  method TEXT,
  tool TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'rate_limited', 'reject', 'held')),
  reason TEXT,
  rule TEXT,
  policy_version INTEGER,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL
);

INSERT INTO calls_next SELECT * FROM calls;
DROP TABLE calls;
ALTER TABLE calls_next RENAME TO calls;

CREATE INDEX calls_by_decision ON calls (decision, seq);
CREATE INDEX calls_by_tool ON calls (tool, seq);
CREATE INDEX calls_by_principal ON calls (principal, seq);
