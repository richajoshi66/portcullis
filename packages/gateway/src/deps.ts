/** Everything a request handler needs, built once per isolate in `index.ts` and faked in tests. */
import type { Authenticator } from "./auth/token.ts";
import type { Config } from "./config.ts";
import type { Approvals } from "./ports/approvals.ts";
import type { AnchorStore, AuditSink, AuditStore } from "./ports/audit.ts";
import type { CallLog } from "./ports/calls.ts";
import type { ToolCatalog } from "./ports/catalog.ts";
import type { PolicyStore } from "./ports/policies.ts";
import type { RateLimiter } from "./ports/rate-limit.ts";
import type { Sessions } from "./ports/sessions.ts";
import type { Fetcher } from "./proxy/forward.ts";

export interface Deps {
  readonly config: Config;
  readonly authenticate: Authenticator;
  /** Outbound HTTP to upstream servers. */
  readonly fetcher: Fetcher;
  readonly audit: AuditSink;
  readonly store: AuditStore;
  readonly anchors: AnchorStore;
  /** The calls table: the same store as `store` in production. */
  readonly calls: CallLog;
  readonly policies: PolicyStore;
  readonly catalog: ToolCatalog;
  readonly rateLimit: RateLimiter;
  readonly sessions: Sessions;
  readonly approvals: Approvals;
  /** Wait; a held call uses it between checks for a decision. */
  readonly sleep: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  readonly clock: () => number;
  readonly newId: () => string;
}
