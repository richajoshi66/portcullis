import type { ApprovalEvent, CallEvent, PolicyEvent, ToolEvent } from "../../src/audit/event.ts";
import { createAuthenticator } from "../../src/auth/token.ts";
import { loadConfig } from "../../src/config.ts";
import type { Deps } from "../../src/deps.ts";
import type { Fetcher } from "../../src/proxy/forward.ts";
import {
  MemoryAnchorStore,
  MemoryApprovals,
  MemoryAuditStore,
  MemoryPolicyStore,
  MemorySessions,
  MemoryToolCatalog,
  memoryRateLimiter,
} from "./memory-stores.ts";
import { TEST_ISSUER, TEST_PUBLIC_URL, TEST_SECRET } from "./tokens.ts";

/** Lets every call through: the data-plane tests that are not about policy start from it. */
export const ALLOW_ALL = "default: allow\nrules: []\n";

export interface TestDeps extends Deps {
  /** Call events the data plane sent to the audit sink. */
  readonly events: CallEvent[];
  readonly policyEvents: PolicyEvent[];
  /** Approved tool definitions. */
  readonly toolEvents: ToolEvent[];
  /** Decisions on held calls. */
  readonly approvalEvents: ApprovalEvent[];
  readonly store: MemoryAuditStore;
  readonly calls: MemoryAuditStore;
  readonly anchors: MemoryAnchorStore;
  readonly policies: MemoryPolicyStore;
  readonly catalog: MemoryToolCatalog;
  readonly rateLimit: ReturnType<typeof memoryRateLimiter>;
  readonly sessions: MemorySessions;
  readonly approvals: MemoryApprovals;
  /** Move the clock forward. */
  advance(ms: number): void;
  /**
   * Runs each time a held call waits, after the fake clock has moved on: a test approves or
   * denies from here, as a person would while the call is waiting.
   */
  whileWaiting: (() => Promise<void>) | null;
}

export interface TestOptions {
  /** The policy stored before the test, or `null` for none. Defaults to `ALLOW_ALL`. */
  readonly policy?: string | null;
}

export function testDeps(
  fetcher: Fetcher,
  vars: Record<string, string> = {},
  options: TestOptions = {},
): TestDeps {
  const config = loadConfig({
    APP_ENV: "local",
    PUBLIC_URL: TEST_PUBLIC_URL,
    JWT_ISSUER: TEST_ISSUER,
    JWT_SECRET: TEST_SECRET,
    UPSTREAMS: JSON.stringify({ notes: "https://notes.upstream.test/mcp" }),
    UPSTREAM_NOTES_TOKEN: "upstream-credential",
    CACHE_SECONDS: "0",
    APPROVAL_WAIT_SECONDS: "0",
    ...vars,
  });
  const events: CallEvent[] = [];
  const policyEvents: PolicyEvent[] = [];
  const toolEvents: ToolEvent[] = [];
  const approvalEvents: ApprovalEvent[] = [];
  let id = 0;
  let now = Date.UTC(2027, 0, 4, 9, 0, 0);
  const clock = () => now;
  const policies = new MemoryPolicyStore();
  const policy = options.policy === undefined ? ALLOW_ALL : options.policy;
  if (policy !== null) {
    policies.versions.push({
      version: 1,
      source: policy,
      digest: "0".repeat(64),
      createdAt: new Date(now).toISOString(),
      createdBy: "setup",
    });
  }
  const store = new MemoryAuditStore();
  const deps: TestDeps = {
    config,
    authenticate: createAuthenticator(config.auth),
    fetcher,
    audit: (event) => {
      if (event.type === "call") {
        events.push(event);
      } else if (event.type === "policy") {
        policyEvents.push(event);
      } else if (event.type === "tool") {
        toolEvents.push(event);
      } else {
        approvalEvents.push(event);
      }
      return Promise.resolve();
    },
    store,
    calls: store,
    anchors: new MemoryAnchorStore(),
    policies,
    catalog: new MemoryToolCatalog(),
    rateLimit: memoryRateLimiter(clock),
    sessions: new MemorySessions(clock),
    approvals: new MemoryApprovals(),
    async sleep(ms) {
      now += ms;
      await deps.whileWaiting?.();
    },
    whileWaiting: null,
    clock,
    newId: () => `id-${String(++id).padStart(8, "0")}`,
    events,
    policyEvents,
    toolEvents,
    approvalEvents,
    advance(ms) {
      now += ms;
    },
  };
  return deps;
}
