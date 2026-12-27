/**
 * The policy in force, as this isolate sees it. The newest stored version is compiled once and
 * kept for `cacheTtlMs`; a version saved through this isolate replaces it at once, and other
 * isolates pick it up when their copy expires (15 seconds by default).
 */
import { log } from "../core/log.ts";
import { TtlCache } from "../core/ttl-cache.ts";
import { compilePolicy, type CompiledPolicy } from "../policy/compile.ts";
import type { PolicyStore } from "../ports/policies.ts";

export type ActivePolicy =
  | { readonly kind: "none" }
  /** Stored but no longer compiles (say, after a library upgrade): every call is denied. */
  | { readonly kind: "invalid"; readonly version: number }
  | { readonly kind: "ready"; readonly policy: CompiledPolicy };

export class PolicySource {
  private readonly cache: TtlCache<"active", ActivePolicy>;
  private compiled: CompiledPolicy | null = null;

  constructor(
    private readonly store: PolicyStore,
    ttlMs: number,
    clock: () => number,
  ) {
    this.cache = new TtlCache(ttlMs, clock);
  }

  active(): Promise<ActivePolicy> {
    return this.cache.get("active", async () => {
      const stored = await this.store.latest();
      if (stored === null) {
        return { kind: "none" };
      }
      if (this.compiled?.version === stored.version) {
        return { kind: "ready", policy: this.compiled };
      }
      const compiled = compilePolicy(stored.source, stored.version);
      if (!compiled.ok) {
        log("error", "the stored policy does not compile; denying every call", {
          version: stored.version,
          issues: compiled.issues.length,
        });
        return { kind: "invalid", version: stored.version };
      }
      this.compiled = compiled.value;
      return { kind: "ready", policy: compiled.value };
    });
  }

  /** A version this isolate just stored takes effect here immediately. */
  replaced(policy: CompiledPolicy): void {
    this.compiled = policy;
    this.cache.set("active", { kind: "ready", policy });
  }
}
