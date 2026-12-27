/** Everything a request handler needs, built once per isolate in `index.ts` and faked in tests. */
import type { Authenticator } from "./auth/token.ts";
import type { Config } from "./config.ts";
import type { AnchorStore, AuditSink, AuditStore } from "./ports/audit.ts";
import type { ToolCatalog } from "./ports/catalog.ts";
import type { PolicyStore } from "./ports/policies.ts";
import type { RateLimiter } from "./ports/rate-limit.ts";
import type { Fetcher } from "./proxy/forward.ts";

export interface Deps {
  readonly config: Config;
  readonly authenticate: Authenticator;
  /** Outbound HTTP to upstream servers. */
  readonly fetcher: Fetcher;
  readonly audit: AuditSink;
  readonly store: AuditStore;
  readonly anchors: AnchorStore;
  readonly policies: PolicyStore;
  readonly catalog: ToolCatalog;
  readonly rateLimit: RateLimiter;
  /** Milliseconds since the epoch. */
  readonly clock: () => number;
  readonly newId: () => string;
}
