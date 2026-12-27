/**
 * Callers authenticate with a bearer token issued for this gateway. The gateway is an OAuth
 * resource server: it checks issuer, audience, expiry and signature, and never forwards the
 * token upstream (MCP 2026-07-28, Authorization: "MUST NOT accept or transit any other tokens").
 */
import {
  createRemoteJWKSet,
  customFetch,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

import type { AuthConfig } from "../config.ts";

export interface Principal {
  readonly subject: string;
  readonly roles: readonly string[];
}

export type AuthFailure = "missing" | "invalid";

export class AuthError extends Error {
  override readonly name = "AuthError";
  constructor(readonly reason: AuthFailure) {
    super(reason === "missing" ? "no bearer token" : "the token was not accepted");
  }
}

/** Verify a request's `Authorization` header for one of the accepted audiences. */
export type Authenticator = (
  authorization: string | null,
  audiences: readonly string[],
) => Promise<Principal>;

const CLOCK_TOLERANCE_SECONDS = 30;

function principalFrom(payload: JWTPayload): Principal {
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new AuthError("invalid");
  }
  const roles = payload["roles"];
  return {
    subject: payload.sub,
    roles: Array.isArray(roles)
      ? roles.filter((role): role is string => typeof role === "string")
      : [],
  };
}

export interface AuthenticatorOptions {
  /** How the issuer's key set is fetched; the runtime's fetch unless a test supplies one. */
  readonly fetchKeys?: (url: string, init: RequestInit) => Promise<Response>;
}

export function createAuthenticator(
  config: AuthConfig,
  options: AuthenticatorOptions = {},
): Authenticator {
  const remote: JWTVerifyGetKey | null =
    config.jwksUrl === null
      ? null
      : createRemoteJWKSet(
          config.jwksUrl,
          options.fetchKeys === undefined ? {} : { [customFetch]: options.fetchKeys },
        );
  const secret = config.secret;

  return async (authorization, audiences) => {
    const match =
      authorization === null ? null : /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(authorization.trim());
    const token = match?.[1];
    if (token === undefined) {
      throw new AuthError("missing");
    }
    const options = {
      issuer: config.issuer,
      audience: [config.audience, ...audiences],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ["exp", "sub"],
    };
    try {
      const { payload } =
        remote !== null
          ? await jwtVerify(token, remote, { ...options, algorithms: ["RS256", "ES256", "EdDSA"] })
          : await jwtVerify(token, secret ?? new Uint8Array(), {
              ...options,
              algorithms: ["HS256"],
            });
      return principalFrom(payload);
    } catch {
      // Signature, issuer, audience, expiry or subject: the caller learns only that it failed.
      throw new AuthError("invalid");
    }
  };
}
