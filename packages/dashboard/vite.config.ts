import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * The dev server injects each stylesheet as an inline <style> element, which the page's
 * Content Security Policy (style-src 'self') blocks, leaving the dashboard unstyled. Allow
 * inline styles in development only; the build links its CSS as a file and keeps the policy.
 */
export function devInlineStyles(): Plugin {
  return {
    name: "portcullis-dev-inline-styles",
    apply: "serve",
    transformIndexHtml: (html) =>
      html.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"),
  };
}

export default defineConfig({
  plugins: [react(), devInlineStyles()],
  server: {
    // Local development: the gateway runs on :8787 (`pnpm --filter @portcullis/gateway dev`).
    proxy: { "/api": "http://localhost:8787" },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["test/setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/main.tsx"],
      thresholds: { statements: 90, branches: 90, functions: 90, lines: 90 },
    },
  },
});
