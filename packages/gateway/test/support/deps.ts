import type { AuditEvent } from "../../src/audit/event.ts";
import { createAuthenticator } from "../../src/auth/token.ts";
import { loadConfig } from "../../src/config.ts";
import type { Deps } from "../../src/deps.ts";
import type { Fetcher } from "../../src/proxy/forward.ts";
import { MemoryAnchorStore, MemoryAuditStore } from "./memory-stores.ts";
import { TEST_ISSUER, TEST_PUBLIC_URL, TEST_SECRET } from "./tokens.ts";

export interface TestDeps extends Deps {
  readonly events: AuditEvent[];
  readonly store: MemoryAuditStore;
  readonly anchors: MemoryAnchorStore;
}

export function testDeps(fetcher: Fetcher, vars: Record<string, string> = {}): TestDeps {
  const config = loadConfig({
    APP_ENV: "local",
    PUBLIC_URL: TEST_PUBLIC_URL,
    JWT_ISSUER: TEST_ISSUER,
    JWT_SECRET: TEST_SECRET,
    UPSTREAMS: JSON.stringify({ notes: "https://notes.upstream.test/mcp" }),
    UPSTREAM_NOTES_TOKEN: "upstream-credential",
    ...vars,
  });
  const events: AuditEvent[] = [];
  let id = 0;
  return {
    config,
    authenticate: createAuthenticator(config.auth),
    fetcher,
    audit: (event) => {
      events.push(event);
      return Promise.resolve();
    },
    store: new MemoryAuditStore(),
    anchors: new MemoryAnchorStore(),
    clock: () => Date.UTC(2027, 0, 4, 9, 0, 0),
    newId: () => `id-${String(++id).padStart(8, "0")}`,
    events,
  };
}
