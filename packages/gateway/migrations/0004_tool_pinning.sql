-- Tool pinning. The tools table from 0002 held whatever was listed last; it is rebuilt here,
-- since it only caches what the next tools/list answer teaches again.
DROP TABLE tools;

-- Each tool's pinned definition and whether it is quarantined.
CREATE TABLE tools (
  upstream TEXT NOT NULL,
  name TEXT NOT NULL,
  pinned_hash TEXT NOT NULL CHECK (length(pinned_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('active', 'quarantined')),
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  changed_at TEXT,
  PRIMARY KEY (upstream, name)
) WITHOUT ROWID;

CREATE INDEX tools_by_status ON tools (status, upstream, name);

-- Every definition seen for each tool: the object as listed, as JSON. Its hash is taken over
-- the canonical (RFC 8785) form.
CREATE TABLE tool_versions (
  upstream TEXT NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  definition TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  PRIMARY KEY (upstream, name, hash)
) WITHOUT ROWID;
