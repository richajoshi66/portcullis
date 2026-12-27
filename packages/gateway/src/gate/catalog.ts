/**
 * The tool catalog as the data plane uses it: tools are learned from the `tools/list` answers
 * agents receive through the gateway, and looked up when they are called.
 *
 * Only hits are cached. A miss always asks the store, so a tool listed through one isolate can
 * be called through another at once.
 */
import { canonicalJson, sha256Hex } from "../audit/chain.ts";
import { TtlCache } from "../core/ttl-cache.ts";
import type { ObservedTool, ToolCatalog, ToolEntry } from "../ports/catalog.ts";
import type { ListedTool } from "../protocol/tools.ts";

export async function observedTool(upstream: string, tool: ListedTool): Promise<ObservedTool> {
  return {
    upstream,
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    schemaHash: await sha256Hex(canonicalJson(tool.inputSchema)),
    descriptionHash: await sha256Hex(
      canonicalJson({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        annotations: tool.annotations,
      }),
    ),
  };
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

  async observe(upstream: string, tools: readonly ListedTool[]): Promise<void> {
    const at = new Date(this.clock()).toISOString();
    const observed = await Promise.all(tools.map((tool) => observedTool(upstream, tool)));
    await this.store.record(observed, at);
    for (const tool of observed) {
      this.cache.delete(`${upstream}\n${tool.name}`);
    }
  }

  list(upstream: string | null): Promise<readonly ToolEntry[]> {
    return this.store.list(upstream);
  }
}
