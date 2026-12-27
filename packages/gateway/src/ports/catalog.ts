/** The tools the gateway has seen each upstream list, with the schemas their calls must meet. */
export interface ToolEntry {
  readonly upstream: string;
  readonly name: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** SHA-256 of the canonical input schema. */
  readonly schemaHash: string;
  /** SHA-256 of the canonical name, title, description and annotations. */
  readonly descriptionHash: string;
  readonly firstSeen: string;
  readonly lastSeen: string;
}

export type ObservedTool = Omit<ToolEntry, "firstSeen" | "lastSeen">;

export interface ToolCatalog {
  find(upstream: string, name: string): Promise<ToolEntry | null>;
  /** Insert or refresh these tools as seen at `at`. A tool keeps its first-seen time. */
  record(tools: readonly ObservedTool[], at: string): Promise<void>;
  list(upstream: string | null): Promise<readonly ToolEntry[]>;
}
