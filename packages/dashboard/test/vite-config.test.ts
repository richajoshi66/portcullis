import type { IndexHtmlTransformHook } from "vite";
import { describe, expect, it } from "vitest";

import { devInlineStyles } from "../vite.config.ts";

describe("the dev server's stylesheet allowance", () => {
  it("allows inline styles when serving, and only then", () => {
    const plugin = devInlineStyles();
    expect(plugin.apply).toBe("serve");
    const transform = plugin.transformIndexHtml as IndexHtmlTransformHook;
    const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self'; connect-src 'self'" />`;
    expect(transform.call({} as never, html, {} as never)).toContain(
      "style-src 'self' 'unsafe-inline'; connect-src 'self'",
    );
  });
});
