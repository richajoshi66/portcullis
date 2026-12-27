/**
 * The one module that reads the Worker's variables and secrets (rule `env-only-in-config`).
 * Everything is validated here, once per isolate; the gateway refuses to serve a configuration
 * it cannot trust instead of guessing.
 */

export type AppEnv = "local" | "preview" | "production";

export interface UpstreamConfig {
  readonly name: string;
  readonly url: URL;
  /** Credential the gateway presents upstream. Never the caller's token (decision record 3). */
  readonly token: string | null;
}

export interface AuthConfig {
  readonly issuer: string;
  /** Audiences a caller's token may name: the gateway itself; per-upstream resources are added. */
  readonly audience: string;
  readonly jwksUrl: URL | null;
  /** HS256 key for local development and tests only. */
  readonly secret: Uint8Array | null;
  readonly adminRole: string;
}

export interface Config {
  readonly appEnv: AppEnv;
  readonly publicUrl: URL;
  readonly auth: AuthConfig;
  readonly upstreams: ReadonlyMap<string, UpstreamConfig>;
  readonly maxBodyBytes: number;
  /** How long an isolate trusts its copy of the policy and the tool catalog. */
  readonly cacheTtlMs: number;
  /** How long a session keeps its labels without a call. */
  readonly sessionIdleMs: number;
  /** How long a held call waits for a person before it is answered. */
  readonly approvalWaitMs: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

const UPSTREAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Whether `name` could name an upstream. Anything else is never echoed into records. */
export function isUpstreamName(name: string): boolean {
  return UPSTREAM_NAME.test(name);
}
const DEFAULT_MAX_BODY_BYTES = 1 << 20;
const DEFAULT_CACHE_SECONDS = 15;
const DEFAULT_SESSION_IDLE_SECONDS = 3600;
const DEFAULT_APPROVAL_WAIT_SECONDS = 20;
const MIN_SECRET_BYTES = 32;

type Vars = Readonly<Record<string, unknown>>;

function text(vars: Vars, name: string): string | null {
  const value = vars[name];
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ConfigError(`${name} must be a string`);
  }
  return value;
}

function required(vars: Vars, name: string): string {
  const value = text(vars, name);
  if (value === null) {
    throw new ConfigError(`${name} is required`);
  }
  return value;
}

function url(name: string, value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
}

function appEnv(vars: Vars): AppEnv {
  const value = text(vars, "APP_ENV") ?? "production";
  if (value !== "local" && value !== "preview" && value !== "production") {
    throw new ConfigError("APP_ENV must be local, preview or production");
  }
  return value;
}

/** The variable holding an upstream's credential: `notes-v2` reads `UPSTREAM_NOTES_V2_TOKEN`. */
export function upstreamTokenVariable(name: string): string {
  return `UPSTREAM_${name.toUpperCase().replaceAll("-", "_")}_TOKEN`;
}

function upstreams(vars: Vars, env: AppEnv): Map<string, UpstreamConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(required(vars, "UPSTREAMS"));
  } catch (error) {
    throw error instanceof ConfigError ? error : new ConfigError("UPSTREAMS must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(
      'UPSTREAMS must be an object such as {"notes": "https://notes.example/mcp"}',
    );
  }
  const result = new Map<string, UpstreamConfig>();
  for (const [name, target] of Object.entries(parsed)) {
    if (!UPSTREAM_NAME.test(name)) {
      throw new ConfigError(`upstream name "${name}" must match ${UPSTREAM_NAME.source}`);
    }
    if (typeof target !== "string") {
      throw new ConfigError(`upstream "${name}" must map to a URL`);
    }
    const targetUrl = url(`upstream "${name}"`, target);
    const plainHttpAllowed = env === "local" && targetUrl.protocol === "http:";
    if (targetUrl.protocol !== "https:" && !plainHttpAllowed) {
      throw new ConfigError(`upstream "${name}" must use https outside local development`);
    }
    result.set(name, { name, url: targetUrl, token: text(vars, upstreamTokenVariable(name)) });
  }
  if (result.size === 0) {
    throw new ConfigError("UPSTREAMS names no upstream");
  }
  return result;
}

function auth(vars: Vars, env: AppEnv, publicUrl: URL): AuthConfig {
  const jwks = text(vars, "JWT_JWKS_URL");
  const secret = text(vars, "JWT_SECRET");
  if ((jwks === null) === (secret === null)) {
    throw new ConfigError("set exactly one of JWT_JWKS_URL and JWT_SECRET");
  }
  if (secret !== null && env === "production") {
    throw new ConfigError(
      "JWT_SECRET (a shared HS256 key) is for local development and tests, not production",
    );
  }
  const key = secret === null ? null : new TextEncoder().encode(secret);
  if (key !== null && key.byteLength < MIN_SECRET_BYTES) {
    throw new ConfigError(`JWT_SECRET must be at least ${String(MIN_SECRET_BYTES)} bytes`);
  }
  const jwksUrl = jwks === null ? null : url("JWT_JWKS_URL", jwks);
  if (jwksUrl !== null && jwksUrl.protocol !== "https:") {
    throw new ConfigError("JWT_JWKS_URL must use https");
  }
  return {
    issuer: required(vars, "JWT_ISSUER"),
    audience: text(vars, "JWT_AUDIENCE") ?? publicUrl.origin,
    jwksUrl,
    secret: key,
    adminRole: text(vars, "ADMIN_ROLE") ?? "portcullis:admin",
  };
}

function maxBodyBytes(vars: Vars): number {
  const value = text(vars, "MAX_BODY_BYTES");
  if (value === null) {
    return DEFAULT_MAX_BODY_BYTES;
  }
  const bytes = Number(value);
  if (!Number.isInteger(bytes) || bytes < 1024 || bytes > 16 << 20) {
    throw new ConfigError("MAX_BODY_BYTES must be an integer from 1024 to 16 MiB");
  }
  return bytes;
}

function cacheTtlMs(vars: Vars): number {
  const value = text(vars, "CACHE_SECONDS");
  if (value === null) {
    return DEFAULT_CACHE_SECONDS * 1000;
  }
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 300) {
    throw new ConfigError("CACHE_SECONDS must be an integer from 0 to 300");
  }
  return seconds * 1000;
}

function sessionIdleMs(vars: Vars): number {
  const value = text(vars, "SESSION_IDLE_SECONDS");
  if (value === null) {
    return DEFAULT_SESSION_IDLE_SECONDS * 1000;
  }
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86_400) {
    throw new ConfigError("SESSION_IDLE_SECONDS must be an integer from 60 to 86400");
  }
  return seconds * 1000;
}

/** Below the 60 s after which the official SDK client gives up on a request. */
function approvalWaitMs(vars: Vars): number {
  const value = text(vars, "APPROVAL_WAIT_SECONDS");
  if (value === null) {
    return DEFAULT_APPROVAL_WAIT_SECONDS * 1000;
  }
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 50) {
    throw new ConfigError("APPROVAL_WAIT_SECONDS must be an integer from 0 to 50");
  }
  return seconds * 1000;
}

export function loadConfig(vars: Vars): Config {
  const env = appEnv(vars);
  const publicUrl = url("PUBLIC_URL", required(vars, "PUBLIC_URL"));
  return {
    appEnv: env,
    publicUrl,
    auth: auth(vars, env, publicUrl),
    upstreams: upstreams(vars, env),
    maxBodyBytes: maxBodyBytes(vars),
    cacheTtlMs: cacheTtlMs(vars),
    sessionIdleMs: sessionIdleMs(vars),
    approvalWaitMs: approvalWaitMs(vars),
  };
}
