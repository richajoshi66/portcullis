-- Approval requests for held calls. Times are milliseconds since the epoch, so expiry is
-- arithmetic in SQL. Arguments are kept only while a request is pending, for the person
-- deciding, and cleared once it is decided or lapses; they never enter the audit chain.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'used', 'expired')),
  principal TEXT NOT NULL,
  session TEXT,
  upstream TEXT NOT NULL,
  method TEXT NOT NULL,
  target TEXT NOT NULL,
  arg_keys TEXT NOT NULL,
  arguments TEXT,
  rule TEXT NOT NULL,
  reason TEXT,
  policy_version INTEGER NOT NULL,
  labels TEXT NOT NULL,
  session_labels TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
  created_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  decided_by TEXT,
  decided_ms INTEGER,
  note TEXT,
  used_ms INTEGER
);

-- One pending request per call at a time, however many isolates hold it at once.
CREATE UNIQUE INDEX approvals_one_pending ON approvals (fingerprint) WHERE status = 'pending';
CREATE INDEX approvals_by_fingerprint ON approvals (fingerprint, status, expires_ms);
CREATE INDEX approvals_by_status ON approvals (status, created_ms);
