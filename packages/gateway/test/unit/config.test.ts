import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig, upstreamTokenVariable } from "../../src/config.ts";

const base = {
  APP_ENV: "local",
  PUBLIC_URL: "https://gateway.test",
  JWT_ISSUER: "https://issuer.test",
  JWT_SECRET: "x".repeat(32),
  UPSTREAMS: JSON.stringify({ notes: "http://localhost:8788/mcp" }),
};

describe("loadConfig", () => {
  it("reads a local configuration, with defaults for the optional values", () => {
    const config = loadConfig({ ...base, UPSTREAM_NOTES_TOKEN: "t" });
    expect(config.appEnv).toBe("local");
    expect(config.auth).toMatchObject({
      audience: "https://gateway.test",
      adminRole: "portcullis:admin",
      jwksUrl: null,
    });
    expect(config.upstreams.get("notes")).toMatchObject({ name: "notes", token: "t" });
    expect(config.maxBodyBytes).toBe(1 << 20);
    expect(config.sessionIdleMs).toBe(3_600_000);
    expect(config.approvalWaitMs).toBe(20_000);
    expect(loadConfig({ ...base, APPROVAL_WAIT_SECONDS: "0" }).approvalWaitMs).toBe(0);
    expect(loadConfig({ ...base, SESSION_IDLE_SECONDS: "600" }).sessionIdleMs).toBe(600_000);
  });

  it("accepts a JWKS issuer in production with https upstreams", () => {
    const config = loadConfig({
      PUBLIC_URL: "https://gateway.test",
      JWT_ISSUER: "https://issuer.test",
      JWT_JWKS_URL: "https://issuer.test/.well-known/jwks.json",
      JWT_AUDIENCE: "portcullis",
      UPSTREAMS: JSON.stringify({ "notes-v2": "https://notes.example/mcp" }),
      MAX_BODY_BYTES: "2048",
      ADMIN_ROLE: "ops",
    });
    expect(config.appEnv).toBe("production");
    expect(config.auth).toMatchObject({ audience: "portcullis", secret: null, adminRole: "ops" });
    expect(config.upstreams.get("notes-v2")?.token).toBeNull();
    expect(config.maxBodyBytes).toBe(2048);
  });

  it.each([
    ["no upstreams", { UPSTREAMS: undefined }, "UPSTREAMS is required"],
    ["upstreams that are not JSON", { UPSTREAMS: "{" }, "must be JSON"],
    ["upstreams that are not an object", { UPSTREAMS: "[]" }, "must be an object"],
    ["an empty upstream map", { UPSTREAMS: "{}" }, "names no upstream"],
    [
      "a bad upstream name",
      { UPSTREAMS: JSON.stringify({ "Bad Name": "https://x" }) },
      "must match",
    ],
    [
      "an upstream that is not a string",
      { UPSTREAMS: JSON.stringify({ notes: 1 }) },
      "must map to a URL",
    ],
    [
      "an upstream that is not a URL",
      { UPSTREAMS: JSON.stringify({ notes: "nope" }) },
      "is not a URL",
    ],
    [
      "plain http outside local development",
      { APP_ENV: "preview", UPSTREAMS: JSON.stringify({ notes: "http://x" }) },
      "must use https",
    ],
    ["both key sources", { JWT_JWKS_URL: "https://issuer.test/jwks" }, "exactly one"],
    ["neither key source", { JWT_SECRET: undefined }, "exactly one"],
    [
      "a shared secret in production",
      { APP_ENV: "production", UPSTREAMS: JSON.stringify({ notes: "https://x" }) },
      "not production",
    ],
    ["a short secret", { JWT_SECRET: "short" }, "at least 32 bytes"],
    [
      "a JWKS URL over http",
      { JWT_SECRET: undefined, JWT_JWKS_URL: "http://issuer.test/jwks" },
      "JWT_JWKS_URL must use https",
    ],
    ["an unknown APP_ENV", { APP_ENV: "staging" }, "APP_ENV"],
    ["a missing PUBLIC_URL", { PUBLIC_URL: undefined }, "PUBLIC_URL is required"],
    ["a non-string variable", { JWT_ISSUER: 5 }, "must be a string"],
    ["a body limit out of range", { MAX_BODY_BYTES: "10" }, "MAX_BODY_BYTES"],
    [
      "an approval wait past the client's patience",
      { APPROVAL_WAIT_SECONDS: "51" },
      "APPROVAL_WAIT",
    ],
    ["a negative approval wait", { APPROVAL_WAIT_SECONDS: "-1" }, "APPROVAL_WAIT"],
    ["a session idle window under a minute", { SESSION_IDLE_SECONDS: "59" }, "SESSION_IDLE"],
    ["a session idle window over a day", { SESSION_IDLE_SECONDS: "86401" }, "SESSION_IDLE"],
    [
      "a session idle window that is not a whole number",
      { SESSION_IDLE_SECONDS: "90.5" },
      "SESSION_IDLE",
    ],
  ])("refuses %s", (_label, override, message) => {
    expect(() => loadConfig({ ...base, ...override })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ...override })).toThrow(message);
  });

  it("names an upstream's credential variable from its name", () => {
    expect(upstreamTokenVariable("notes-v2")).toBe("UPSTREAM_NOTES_V2_TOKEN");
  });
});
