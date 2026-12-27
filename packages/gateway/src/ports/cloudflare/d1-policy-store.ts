/** Policy versions in D1. */
import type { PolicyStore, StoredPolicy } from "../policies.ts";

interface PolicyRow {
  version: number;
  source: string;
  digest: string;
  created_at: string;
  created_by: string;
}

function fromRow(row: PolicyRow): StoredPolicy {
  return {
    version: row.version,
    source: row.source,
    digest: row.digest,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export class D1PolicyStore implements PolicyStore {
  constructor(private readonly db: D1Database) {}

  async latest(): Promise<StoredPolicy | null> {
    const row = await this.db
      .prepare(
        "SELECT version, source, digest, created_at, created_by FROM policies ORDER BY version DESC LIMIT 1",
      )
      .first<PolicyRow>();
    return row === null ? null : fromRow(row);
  }

  async save(policy: Omit<StoredPolicy, "version">): Promise<StoredPolicy> {
    const row = await this.db
      .prepare(
        "INSERT INTO policies (source, digest, created_at, created_by) VALUES (?, ?, ?, ?) RETURNING version, source, digest, created_at, created_by",
      )
      .bind(policy.source, policy.digest, policy.createdAt, policy.createdBy)
      .first<PolicyRow>();
    if (row === null) {
      throw new Error("the policy insert returned no row");
    }
    return fromRow(row);
  }
}
