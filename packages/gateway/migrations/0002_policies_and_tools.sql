-- Policy versions: append-only; the highest version is in force.
CREATE TABLE policies (
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);

-- Tools learned from the tools/list answers agents receive through the gateway.
CREATE TABLE tools (
  upstream TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT,
  description TEXT,
  input_schema TEXT NOT NULL,
  schema_hash TEXT NOT NULL CHECK (length(schema_hash) = 64),
  description_hash TEXT NOT NULL CHECK (length(description_hash) = 64),
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (upstream, name)
) WITHOUT ROWID;
