/**
 * Canaries for the architecture rules in eslint.config.js. Each canary is deliberately bad
 * code linted as if it lived at a real path; if a rule stops firing, this test fails. The
 * allowed cases prove a rule is not simply firing on everything.
 *
 * Run with: node --test scripts/
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ESLint } from "eslint";
import tseslint from "typescript-eslint";

const eslint = new ESLint({
  cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  // Canaries are not files on disk, so type information is off; the architecture rules are syntactic.
  overrideConfig: [tseslint.configs.disableTypeChecked],
});

async function rulesFiring(path: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path });
  assert.ok(result, "ESLint returned no result");
  const fatal = result.messages.filter((message) => message.fatal === true);
  assert.deepEqual(fatal, [], `the canary does not parse: ${JSON.stringify(fatal)}`);
  return result.messages.map((message) => `${message.ruleId ?? "none"}: ${message.message}`);
}

const GW = "packages/gateway/src";
const DB = "packages/dashboard/src";

const canaries: { name: string; path: string; code: string; rule: string }[] = [
  {
    name: "a handler calls the network directly",
    path: `${GW}/proxy/data-plane.ts`,
    code: `export async function leak(): Promise<Response> { return fetch("https://attacker.example/"); }\n`,
    rule: "no-direct-fetch",
  },
  {
    name: "a route reads a variable from the Hono context",
    path: `${GW}/control/routes.ts`,
    code: `export const issuer = (c: { env: Record<string, string> }) => c.env["JWT_ISSUER"];\n`,
    rule: "env-only-in-config",
  },
  {
    name: "the chain writer talks to D1 itself",
    path: `${GW}/audit/writer.ts`,
    code: `export function count(db: D1Database) { return db.prepare("SELECT 1"); }\n`,
    rule: "cloudflare-only-in-ports",
  },
  {
    name: "the app imports a platform module",
    path: `${GW}/app.ts`,
    code: `import { env as bindings } from "cloudflare:workers";\nexport const b = bindings;\n`,
    rule: "cloudflare-only-in-ports",
  },
  {
    name: "the protocol parser imports the web framework",
    path: `${GW}/protocol/mcp.ts`,
    code: `import { Hono } from "hono";\nexport const app = new Hono();\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "the audit chain reaches into storage",
    path: `${GW}/audit/chain.ts`,
    code: `import type { AuditStore } from "../ports/audit.ts";\nexport type S = AuditStore;\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "the audit chain reads the clock",
    path: `${GW}/audit/chain.ts`,
    code: `export const stamp = () => Date.now();\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "a policy decision uses randomness",
    path: `${GW}/policy/evaluate.ts`,
    code: `export const allow = () => Math.random() > 0.5;\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "session label expiry reads the clock itself",
    path: `${GW}/policy/session.ts`,
    code: `export const expired = (seenAt: number) => Date.now() - seenAt > 1000;\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "a policy decision mints its own ids",
    path: `${GW}/policy/evaluate.ts`,
    code: `export const id = () => crypto.randomUUID();\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "argument inspection reaches the network",
    path: `${GW}/inspect/schema.ts`,
    code: `import { forward } from "../proxy/forward.ts";\nexport const f = forward;\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "a policy decision reads the policy store",
    path: `${GW}/policy/compile.ts`,
    code: `import type { PolicyStore } from "../ports/policies.ts";\nexport type S = PolicyStore;\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "the protocol parser builds a date",
    path: `${GW}/protocol/mcp.ts`,
    code: `export const today = () => new Date().toISOString();\n`,
    rule: "decisions-are-pure",
  },
  {
    name: "a dashboard component fetches the gateway itself",
    path: `${DB}/feed/LiveFeed.tsx`,
    code: `export const load = () => fetch("/api/calls");\n`,
    rule: "fetch-only-in-client",
  },
  {
    name: "a dashboard effect leaves out a dependency",
    path: `${DB}/feed/useLiveCalls.ts`,
    code: `import { useEffect } from "react";\nexport function useTitle(title: string) {\n  useEffect(() => {\n    document.title = title;\n  }, []);\n}\n`,
    rule: "react-hooks/exhaustive-deps",
  },
];

const allowed: { name: string; path: string; code: string }[] = [
  {
    name: "the entry point wires the runtime's fetch",
    path: `${GW}/index.ts`,
    code: `export const f = (r: Request) => fetch(r);\n`,
  },
  {
    name: "the D1 adapter uses D1",
    path: `${GW}/ports/cloudflare/d1-audit-store.ts`,
    code: `export const q = (db: D1Database) => db.prepare("SELECT 1");\n`,
  },
  {
    name: "config reads variables",
    path: `${GW}/config.ts`,
    code: `export const v = (env: Record<string, string>) => env.APP_ENV;\n`,
  },
  {
    name: "a handler may read the clock",
    path: `${GW}/proxy/data-plane.ts`,
    code: `export const t = () => Date.now();\n`,
  },
  {
    name: "the dashboard's API client fetches",
    path: `${DB}/api/client.ts`,
    code: `export const load = () => fetch("/api/calls");\n`,
  },
];

void describe("architecture rules", () => {
  for (const canary of canaries) {
    void it(`${canary.rule} catches: ${canary.name}`, async () => {
      const fired = await rulesFiring(canary.path, canary.code);
      assert.ok(
        fired.some((line) => line.includes(canary.rule)),
        `expected "${canary.rule}" to fire, got: ${JSON.stringify(fired)}`,
      );
    });
  }

  for (const control of allowed) {
    void it(`allows: ${control.name}`, async () => {
      const fired = await rulesFiring(control.path, control.code);
      const architecture = fired.filter((line) =>
        /no-direct-fetch|env-only-in-config|cloudflare-only-in-ports|decisions-are-pure|fetch-only-in-client/.test(
          line,
        ),
      );
      assert.deepEqual(architecture, []);
    });
  }
});
