/**
 * The tools the gateway has seen each upstream list, pinned on first sight.
 *
 * A tool's definition is the whole object the server listed, and its hash is the SHA-256 of
 * that object in canonical JSON. The first definition seen is pinned. A later, different
 * definition is kept as a version and quarantines the tool until an administrator approves one.
 */
export type ToolStatus = "active" | "quarantined";

export interface ToolEntry {
  readonly upstream: string;
  readonly name: string;
  readonly status: ToolStatus;
  /** The hash of the pinned definition. */
  readonly hash: string;
  /** The pinned definition: what calls are checked against. */
  readonly definition: Readonly<Record<string, unknown>>;
  readonly firstSeen: string;
  readonly lastSeen: string;
  /** When a definition other than the pinned one was first seen, while quarantined. */
  readonly changedAt: string | null;
}

export interface ToolVersion {
  readonly hash: string;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly firstSeen: string;
}

export interface ObservedTool {
  readonly upstream: string;
  readonly name: string;
  readonly hash: string;
  readonly definition: Readonly<Record<string, unknown>>;
}

export interface ToolCatalog {
  find(upstream: string, name: string): Promise<ToolEntry | null>;
  /**
   * Record one upstream's listed tools, seen at `at`, in one transaction: keep every new
   * definition as a version, pin tools seen for the first time (the first entry wins if a name
   * repeats), and quarantine any tool listed with a definition other than its pinned one.
   * Returns the entries for the names listed, as they stand afterwards.
   */
  record(
    upstream: string,
    tools: readonly ObservedTool[],
    at: string,
  ): Promise<readonly ToolEntry[]>;
  list(upstream: string | null, status: ToolStatus | null): Promise<readonly ToolEntry[]>;
  /** Every definition seen for a tool, oldest first. */
  versions(upstream: string, name: string): Promise<readonly ToolVersion[]>;
  /** Pin a seen version and make the tool active; `null` if the tool has no such version. */
  approve(upstream: string, name: string, hash: string): Promise<ToolEntry | null>;
}
