/** Where policy versions are kept. Versions only grow; the newest one is in force. */
export interface StoredPolicy {
  readonly version: number;
  readonly source: string;
  /** SHA-256 of the source, as recorded in the audit chain. */
  readonly digest: string;
  readonly createdAt: string;
  readonly createdBy: string;
}

export interface PolicyStore {
  latest(): Promise<StoredPolicy | null>;
  /** Store a new version; the store assigns the next version number. */
  save(policy: Omit<StoredPolicy, "version">): Promise<StoredPolicy>;
}
