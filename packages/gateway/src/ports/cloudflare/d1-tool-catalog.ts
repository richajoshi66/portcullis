/**
 * The tool catalog in D1. Recording a tool list is one batch (one transaction) of four
 * statements whatever the list's length: the tools travel as one JSON array read by `json_each`.
 */
import type { ObservedTool, ToolCatalog, ToolEntry, ToolStatus, ToolVersion } from "../catalog.ts";

interface ToolRow {
  upstream: string;
  name: string;
  status: ToolStatus;
  pinned_hash: string;
  definition: string;
  first_seen: string;
  last_seen: string;
  changed_at: string | null;
}

const SELECT = `SELECT t.upstream, t.name, t.status, t.pinned_hash, v.definition,
  t.first_seen, t.last_seen, t.changed_at
  FROM tools t JOIN tool_versions v
    ON v.upstream = t.upstream AND v.name = t.name AND v.hash = t.pinned_hash`;

/** The names in the JSON array bound as parameter `n`. */
const listed = (n: number) => `SELECT json_extract(value, '$.name') FROM json_each(?${String(n)})`;

/** True when the array bound as ?3 lists this tool with a definition other than the pinned one. */
const CHANGED = `EXISTS (SELECT 1 FROM json_each(?3)
  WHERE json_extract(value, '$.name') = tools.name
    AND json_extract(value, '$.hash') != tools.pinned_hash)`;

function fromRow(row: ToolRow): ToolEntry {
  return {
    upstream: row.upstream,
    name: row.name,
    status: row.status,
    hash: row.pinned_hash,
    definition: JSON.parse(row.definition) as Record<string, unknown>,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    changedAt: row.changed_at,
  };
}

export class D1ToolCatalog implements ToolCatalog {
  constructor(private readonly db: D1Database) {}

  async find(upstream: string, name: string): Promise<ToolEntry | null> {
    const row = await this.db
      .prepare(`${SELECT} WHERE t.upstream = ? AND t.name = ?`)
      .bind(upstream, name)
      .first<ToolRow>();
    return row === null ? null : fromRow(row);
  }

  async record(
    upstream: string,
    tools: readonly ObservedTool[],
    at: string,
  ): Promise<readonly ToolEntry[]> {
    if (tools.length === 0) {
      return [];
    }
    const json = JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        hash: tool.hash,
        definition: JSON.stringify(tool.definition),
      })),
    );
    // In SQLite every SET expression reads the row as it was, so status and changed_at agree.
    const [, , , selected] = await this.db.batch<ToolRow>([
      this.db
        .prepare(
          `INSERT INTO tool_versions (upstream, name, hash, definition, first_seen)
           SELECT ?1, json_extract(value, '$.name'), json_extract(value, '$.hash'),
                  json_extract(value, '$.definition'), ?2
           FROM json_each(?3) WHERE true
           ON CONFLICT DO NOTHING`,
        )
        .bind(upstream, at, json),
      this.db
        .prepare(
          `INSERT INTO tools (upstream, name, pinned_hash, status, first_seen, last_seen, changed_at)
           SELECT ?1, json_extract(value, '$.name'), json_extract(value, '$.hash'), 'active', ?2, ?2, NULL
           FROM json_each(?3) WHERE true
           ON CONFLICT DO NOTHING`,
        )
        .bind(upstream, at, json),
      this.db
        .prepare(
          `UPDATE tools SET
             last_seen = ?2,
             changed_at = CASE WHEN status = 'active' AND ${CHANGED} THEN ?2 ELSE changed_at END,
             status = CASE WHEN ${CHANGED} THEN 'quarantined' ELSE status END
           WHERE upstream = ?1 AND name IN (${listed(3)})`,
        )
        .bind(upstream, at, json),
      this.db
        .prepare(`${SELECT} WHERE t.upstream = ?1 AND t.name IN (${listed(2)})`)
        .bind(upstream, json),
    ]);
    return (selected?.results ?? []).map(fromRow);
  }

  async list(upstream: string | null, status: ToolStatus | null): Promise<readonly ToolEntry[]> {
    const { results } = await this.db
      .prepare(
        `${SELECT} WHERE (?1 IS NULL OR t.upstream = ?1) AND (?2 IS NULL OR t.status = ?2)
         ORDER BY t.upstream, t.name`,
      )
      .bind(upstream, status)
      .all<ToolRow>();
    return results.map(fromRow);
  }

  async versions(upstream: string, name: string): Promise<readonly ToolVersion[]> {
    const { results } = await this.db
      .prepare(
        `SELECT hash, definition, first_seen FROM tool_versions
         WHERE upstream = ? AND name = ? ORDER BY first_seen, hash`,
      )
      .bind(upstream, name)
      .all<{ hash: string; definition: string; first_seen: string }>();
    return results.map((row) => ({
      hash: row.hash,
      definition: JSON.parse(row.definition) as Record<string, unknown>,
      firstSeen: row.first_seen,
    }));
  }

  async approve(upstream: string, name: string, hash: string): Promise<ToolEntry | null> {
    const [, selected] = await this.db.batch<ToolRow>([
      this.db
        .prepare(
          `UPDATE tools SET pinned_hash = ?3, status = 'active', changed_at = NULL
           WHERE upstream = ?1 AND name = ?2
             AND EXISTS (SELECT 1 FROM tool_versions
                         WHERE upstream = ?1 AND name = ?2 AND hash = ?3)`,
        )
        .bind(upstream, name, hash),
      this.db
        .prepare(`${SELECT} WHERE t.upstream = ?1 AND t.name = ?2 AND t.pinned_hash = ?3`)
        .bind(upstream, name, hash),
    ]);
    const row = selected?.results[0];
    return row === undefined ? null : fromRow(row);
  }
}
