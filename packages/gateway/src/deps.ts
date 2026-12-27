/** Everything a request handler needs, built once per isolate in `index.ts` and faked in tests. */
import type { Authenticator } from "./auth/token.ts";
import type { Config } from "./config.ts";
import type { AnchorStore, AuditSink, AuditStore } from "./ports/audit.ts";
import type { Fetcher } from "./proxy/forward.ts";

export interface Deps {
  readonly config: Config;
  readonly authenticate: Authenticator;
  /** Outbound HTTP to upstream servers. */
  readonly fetcher: Fetcher;
  readonly audit: AuditSink;
  readonly store: AuditStore;
  readonly anchors: AnchorStore;
  /** Milliseconds since the epoch. */
  readonly clock: () => number;
  readonly newId: () => string;
}
