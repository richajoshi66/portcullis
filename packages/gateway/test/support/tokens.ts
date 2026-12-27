import { SignJWT } from "jose";

export const TEST_SECRET = "test-secret-that-is-at-least-32-bytes-long";
export const TEST_ISSUER = "https://issuer.portcullis.local";
export const TEST_PUBLIC_URL = "https://gateway.test";

interface TokenOptions {
  readonly subject?: string;
  readonly roles?: readonly string[];
  readonly audience?: string;
  readonly issuer?: string;
  readonly secret?: string;
  readonly expiresIn?: string;
}

/** An HS256 token as the test configuration accepts it, unless an option says otherwise. */
export async function token(options: TokenOptions = {}): Promise<string> {
  return new SignJWT({ roles: options.roles ?? [] })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(options.subject ?? "agent-1")
    .setIssuer(options.issuer ?? TEST_ISSUER)
    .setAudience(options.audience ?? new URL(TEST_PUBLIC_URL).origin)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "5m")
    .sign(new TextEncoder().encode(options.secret ?? TEST_SECRET));
}
