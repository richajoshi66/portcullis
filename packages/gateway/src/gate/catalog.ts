/**
 * The tool catalog as the data plane uses it: tools are learned from the `tools/list` answers
 * agents receive through the gateway, pinned on first sight, and looked up when they are called.
 *
 * Only hits are cached. A miss always asks the store, so a tool listed through one isolate can
 * be called through another at once. A quarantine found by another isolate reaches this one
 * when its cached entry expires (`CACHE_SECONDS`).
 */
import { canonicalJson, sha256Hex } from "../audit/chain.ts";
import { TtlCache } from "../core/ttl-cache.ts";
import type { ObservedTool, ToolCatalog, ToolEntry, ToolStatus } from "../ports/catalog.ts";
import type { ListedTool } from "../protocol/tools.ts";

export async function observedTool(upstream: string, tool: ListedTool): Promise<ObservedTool> {
  return {
    upstream,
    name: tool.name,
    hash: await sha256Hex(canonicalJson(tool.definition)),
    definition: tool.definition,
  };
}

/** What the agent may be shown of one tool list: the entries whose definition is pinned and active. */
export interface Observed {
  readonly shown: readonly ListedTool[];
  readonly quarantined: readonly string[];
}

export class CatalogView {
  private readonly cache: TtlCache<string, ToolEntry>;

  constructor(
    private readonly store: ToolCatalog,
    ttlMs: number,
    private readonly clock: () => number,
  ) {
    this.cache = new TtlCache(ttlMs, clock);
  }

  async find(upstream: string, name: string): Promise<ToolEntry | null> {
    const key = `${upstream}\n${name}`;
    const cached = this.cache.peek(key);
    if (cached !== undefined) {
      return cached;
    }
    const found = await this.store.find(upstream, name);
    if (found !== null) {
      this.cache.set(key, found);
    }
    return found;
  }

  /**
   * Record a listed set of tools and say which of them the agent may see: an entry is shown
   * only if its tool is active and the entry is exactly the pinned definition.
   */
  async observe(upstream: string, tools: readonly ListedTool[]): Promise<Observed> {
    const at = new Date(this.clock()).toISOString();
    const observed = await Promise.all(tools.map((tool) => observedTool(upstream, tool)));
    const entries = await this.store.record(upstream, observed, at);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const shown: ListedTool[] = [];
    const quarantined = new Set<string>();
    observed.forEach((tool, index) => {
      const entry = byName.get(tool.name);
      this.cache.delete(`${upstream}\n${tool.name}`);
      if (entry?.status === "active" && entry.hash === tool.hash) {
        shown.push(tools[index] as ListedTool);
      } else {
        quarantined.add(tool.name);
      }
    });
    return { shown, quarantined: [...quarantined].sort() };
  }

  list(upstream: string | null, status: ToolStatus | null): Promise<readonly ToolEntry[]> {
    return this.store.list(upstream, status);
  }

  versions(upstream: string, name: string) {
    return this.store.versions(upstream, name);
  }

  async approve(upstream: string, name: string, hash: string): Promise<ToolEntry | null> {
    const entry = await this.store.approve(upstream, name, hash);
    this.cache.delete(`${upstream}\n${name}`);
    return entry;
  }
}
