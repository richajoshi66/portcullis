/** The tool catalog in D1. */
import type { ObservedTool, ToolCatalog, ToolEntry } from "../catalog.ts";

interface ToolRow {
  upstream: string;
  name: string;
  title: string | null;
  description: string | null;
  input_schema: string;
  schema_hash: string;
  description_hash: string;
  first_seen: string;
  last_seen: string;
}

const COLUMNS =
  "upstream, name, title, description, input_schema, schema_hash, description_hash, first_seen, last_seen";

function fromRow(row: ToolRow): ToolEntry {
  return {
    upstream: row.upstream,
    name: row.name,
    title: row.title,
    description: row.description,
    inputSchema: JSON.parse(row.input_schema) as Record<string, unknown>,
    schemaHash: row.schema_hash,
    descriptionHash: row.description_hash,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
  };
}

export class D1ToolCatalog implements ToolCatalog {
  constructor(private readonly db: D1Database) {}

  async find(upstream: string, name: string): Promise<ToolEntry | null> {
    const row = await this.db
      .prepare(`SELECT ${COLUMNS} FROM tools WHERE upstream = ? AND name = ?`)
      .bind(upstream, name)
      .first<ToolRow>();
    return row === null ? null : fromRow(row);
  }

  async record(tools: readonly ObservedTool[], at: string): Promise<void> {
    if (tools.length === 0) {
      return;
    }
    const upsert = this.db.prepare(
      `INSERT INTO tools (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (upstream, name) DO UPDATE SET
         title = excluded.title, description = excluded.description,
         input_schema = excluded.input_schema, schema_hash = excluded.schema_hash,
         description_hash = excluded.description_hash, last_seen = excluded.last_seen`,
    );
    await this.db.batch(
      tools.map((tool) =>
        upsert.bind(
          tool.upstream,
          tool.name,
          tool.title,
          tool.description,
          JSON.stringify(tool.inputSchema),
          tool.schemaHash,
          tool.descriptionHash,
          at,
          at,
        ),
      ),
    );
  }

  async list(upstream: string | null): Promise<readonly ToolEntry[]> {
    const statement =
      upstream === null
        ? this.db.prepare(`SELECT ${COLUMNS} FROM tools ORDER BY upstream, name`)
        : this.db
            .prepare(`SELECT ${COLUMNS} FROM tools WHERE upstream = ? ORDER BY name`)
            .bind(upstream);
    const { results } = await statement.all<ToolRow>();
    return results.map(fromRow);
  }
}
