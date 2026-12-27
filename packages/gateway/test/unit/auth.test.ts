import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";

import { AuthError, createAuthenticator } from "../../src/auth/token.ts";
import { loadConfig } from "../../src/config.ts";
import { TEST_ISSUER, TEST_PUBLIC_URL, TEST_SECRET, token } from "../support/tokens.ts";

const AUDIENCE = new URL(TEST_PUBLIC_URL).origin;

async function issuer() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const sign = (claims: Record<string, unknown>, sub: string | null = "agent-7") => {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(TEST_ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m");
    return (sub === null ? jwt : jwt.setSubject(sub)).sign(privateKey);
  };
  return { jwk, sign };
}

function jwksAuthenticator(keys: unknown, fetched: string[] = []) {
  const config = loadConfig({
    PUBLIC_URL: TEST_PUBLIC_URL,
    JWT_ISSUER: TEST_ISSUER,
    JWT_JWKS_URL: "https://issuer.test/.well-known/jwks.json",
    UPSTREAMS: JSON.stringify({ notes: "https://notes.test/mcp" }),
  });
  return createAuthenticator(config.auth, {
    fetchKeys: (url) => {
      fetched.push(url);
      return Promise.resolve(Response.json({ keys }));
    },
  });
}

describe("the authenticator", () => {
  it("verifies an asymmetric token against the issuer's key set, read once", async () => {
    const { jwk, sign } = await issuer();
    const fetched: string[] = [];
    const authenticate = jwksAuthenticator([jwk], fetched);
    const bearer = await sign({ roles: ["portcullis:admin", 5] });
    expect(await authenticate(`Bearer ${bearer}`, [])).toEqual({
      subject: "agent-7",
      roles: ["portcullis:admin"],
    });
    await authenticate(`Bearer ${bearer}`, []);
    expect(fetched).toEqual(["https://issuer.test/.well-known/jwks.json"]);
  });

  it("refuses a token signed by a key the issuer does not publish", async () => {
    const published = await issuer();
    const stranger = await issuer();
    const authenticate = jwksAuthenticator([published.jwk]);
    await expect(authenticate(`Bearer ${await stranger.sign({})}`, [])).rejects.toMatchObject({
      reason: "invalid",
    });
  });

  it("refuses an HS256 token when the gateway expects the issuer's keys (no algorithm confusion)", async () => {
    const { jwk } = await issuer();
    const authenticate = jwksAuthenticator([jwk]);
    await expect(authenticate(`Bearer ${await token()}`, [])).rejects.toBeInstanceOf(AuthError);
  });

  it("refuses an unsigned token (alg none) with either key source", async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = [
      encode({ alg: "none", typ: "JWT" }),
      encode({
        iss: TEST_ISSUER,
        aud: AUDIENCE,
        sub: "agent-7",
        roles: ["portcullis:admin"],
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
      "",
    ].join(".");
    const { jwk } = await issuer();
    const secretConfig = loadConfig({
      APP_ENV: "local",
      PUBLIC_URL: TEST_PUBLIC_URL,
      JWT_ISSUER: TEST_ISSUER,
      JWT_SECRET: TEST_SECRET,
      UPSTREAMS: JSON.stringify({ notes: "https://notes.test/mcp" }),
    });
    for (const authenticate of [jwksAuthenticator([jwk]), createAuthenticator(secretConfig.auth)]) {
      await expect(authenticate(`Bearer ${unsigned}`, [])).rejects.toMatchObject({
        reason: "invalid",
      });
    }
  });

  it("refuses a token without a subject, and a malformed header", async () => {
    const { jwk, sign } = await issuer();
    const authenticate = jwksAuthenticator([jwk]);
    await expect(authenticate(`Bearer ${await sign({}, null)}`, [])).rejects.toMatchObject({
      reason: "invalid",
    });
    await expect(authenticate(`Bearer ${await sign({}, "")}`, [])).rejects.toMatchObject({
      reason: "invalid",
    });
    await expect(authenticate("Basic abc", [])).rejects.toMatchObject({ reason: "missing" });
    await expect(authenticate(null, [])).rejects.toMatchObject({ reason: "missing" });
  });
});
