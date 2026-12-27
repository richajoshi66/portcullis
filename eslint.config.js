// Lint and the architecture rules. Every rule named in AGENTS.md lives here, and each one has a
// canary in scripts/architecture.test.ts that must keep failing.
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const GATEWAY = "packages/gateway/src";
const DASHBOARD = "packages/dashboard";

/** The pure modules: decisions that must not depend on I/O, the clock or randomness. */
export const PURE_FILES = [
  `${GATEWAY}/protocol/**/*.ts`,
  `${GATEWAY}/audit/chain.ts`,
  `${GATEWAY}/policy/**/*.ts`,
  `${GATEWAY}/inspect/**/*.ts`,
];

const CLOUDFLARE_TYPES = [
  "D1Database",
  "R2Bucket",
  "Queue",
  "DurableObjectNamespace",
  "KVNamespace",
];

export default tseslint.config(
  { ignores: ["**/node_modules", "**/coverage", "**/dist", "**/.wrangler", "harness/**"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.worker },
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // Rules for the gateway's source.
    files: [`${GATEWAY}/**/*.ts`],
    rules: {
      // no-direct-fetch: outbound HTTP goes through the injected fetcher that proxy/forward.ts
      // uses; only the entry point hands the runtime's fetch to it.
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "no-direct-fetch: use the fetcher in Deps (proxy/forward.ts); only src/index.ts wires the runtime's fetch.",
        },
      ],
      // env-only-in-config: Worker variables and bindings are read in config.ts and index.ts only.
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[object.name='env'], MemberExpression[property.name='env']",
          message:
            "env-only-in-config: read variables in src/config.ts and bindings in src/index.ts.",
        },
      ],
      // cloudflare-only-in-ports: platform bindings stay behind the storage ports.
      "@typescript-eslint/no-restricted-types": [
        "error",
        {
          types: Object.fromEntries(
            CLOUDFLARE_TYPES.map((name) => [
              name,
              `cloudflare-only-in-ports: use the interfaces in src/ports/ instead of ${name}.`,
            ]),
          ),
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["cloudflare:*"],
              message:
                "cloudflare-only-in-ports: platform modules belong in src/ports/cloudflare/.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [`${GATEWAY}/index.ts`],
    rules: {
      "no-restricted-globals": "off",
      "no-restricted-syntax": "off",
      "@typescript-eslint/no-restricted-types": "off",
    },
  },
  {
    files: [`${GATEWAY}/config.ts`],
    rules: { "no-restricted-syntax": "off" },
  },
  {
    files: [`${GATEWAY}/ports/cloudflare/**/*.ts`],
    rules: { "@typescript-eslint/no-restricted-types": "off", "no-restricted-imports": "off" },
  },
  {
    // decisions-are-pure: no framework, no storage, no network, no clock, no randomness.
    files: PURE_FILES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "hono",
                "hono/*",
                "jose",
                "cloudflare:*",
                "**/ports/**",
                "**/proxy/**",
                "**/control/**",
                "**/auth/**",
                "**/app.ts",
                "**/index.ts",
                "**/config.ts",
                "**/deps.ts",
              ],
              message:
                "decisions-are-pure: a pure module may import only other pure modules and canonicalize.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name='Date']",
          message: "decisions-are-pure: take the time as an argument.",
        },
        {
          selector: "MemberExpression[object.name='Date'][property.name='now']",
          message: "decisions-are-pure: take the time as an argument.",
        },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: "decisions-are-pure: no randomness in a decision.",
        },
        {
          selector: "MemberExpression[object.name='crypto'][property.name='randomUUID']",
          message: "decisions-are-pure: take ids as arguments.",
        },
        {
          selector: "MemberExpression[object.name='env'], MemberExpression[property.name='env']",
          message: "env-only-in-config",
        },
      ],
    },
  },
  {
    // The dashboard: a browser app with React's rules of hooks.
    files: [`${DASHBOARD}/**/*.{ts,tsx}`],
    plugins: { "react-hooks": reactHooks },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      "react-hooks/exhaustive-deps": "error",
      // fetch-only-in-client: every request to the gateway goes through src/api/client.ts, which
      // validates what comes back and turns auth failures into one error type.
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "fetch-only-in-client: call the gateway through src/api/client.ts.",
        },
      ],
    },
  },
  {
    files: [`${DASHBOARD}/src/api/client.ts`, `${DASHBOARD}/test/**/*.{ts,tsx}`],
    rules: { "no-restricted-globals": "off" },
  },
  {
    files: ["packages/*/test/**/*.{ts,tsx}", "scripts/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
    },
  },
  {
    files: ["**/*.js", "**/*.mjs", "**/vitest.config.ts", "**/vite.config.ts"],
    ...tseslint.configs.disableTypeChecked,
  },
);
