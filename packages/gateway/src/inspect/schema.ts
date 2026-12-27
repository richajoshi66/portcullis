/**
 * Checking a tool call's arguments against the input schema its server declared.
 *
 * The validator is @cfworker/json-schema: it interprets schemas instead of generating code,
 * which Workers forbid (no `eval`, no `new Function`). Compiled validators are kept per schema
 * hash, so a schema is dereferenced once per isolate, not once per call.
 *
 * The schema comes from the upstream server. Its `pattern` keywords run as JavaScript regular
 * expressions on the caller's arguments, so a hostile server could make validation slow; the
 * Workers CPU limit ends such a request. See docs/THREAT_MODEL.md.
 */
import { Validator, type SchemaDraft } from "@cfworker/json-schema";

export type ArgumentCheck =
  { readonly ok: true } | { readonly ok: false; readonly problems: readonly string[] };

const MAX_CACHED = 256;
const MAX_PROBLEMS = 5;
const WRAPPERS = new Set([
  "properties",
  "items",
  "$ref",
  "allOf",
  "anyOf",
  "oneOf",
  "if",
  "then",
  "else",
  "prefixItems",
  "additionalProperties",
  "dependentSchemas",
  "unevaluatedProperties",
]);

const validators = new Map<string, Validator>();

/** The dialect a schema declares; MCP's default since 2025-11-25 is 2020-12. */
export function draftOf(schema: Readonly<Record<string, unknown>>): SchemaDraft {
  const declared = schema["$schema"];
  if (typeof declared !== "string") {
    return "2020-12";
  }
  if (declared.includes("draft-04")) {
    return "4";
  }
  if (declared.includes("draft-07") || declared.includes("draft-06")) {
    return "7";
  }
  if (declared.includes("2019-09")) {
    return "2019-09";
  }
  return "2020-12";
}

function validatorFor(hash: string, schema: Readonly<Record<string, unknown>>): Validator {
  let validator = validators.get(hash);
  if (validator === undefined) {
    validator = new Validator(schema, draftOf(schema), false);
    if (validators.size >= MAX_CACHED) {
      const oldest = validators.keys().next().value;
      if (oldest !== undefined) {
        validators.delete(oldest);
      }
    }
    validators.set(hash, validator);
  }
  return validator;
}

/**
 * Check `args` against `schema`, identified by `hash` for caching. The problems name where the
 * arguments fail and why; they go back only to the caller who sent those arguments.
 */
export function checkArguments(
  hash: string,
  schema: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): ArgumentCheck {
  let result: ReturnType<Validator["validate"]>;
  try {
    result = validatorFor(hash, schema).validate(args);
  } catch {
    return { ok: false, problems: ["the tool's input schema could not be used"] };
  }
  if (result.valid) {
    return { ok: true };
  }
  const leaves = result.errors.filter((error) => !WRAPPERS.has(error.keyword));
  const chosen = (leaves.length > 0 ? leaves : result.errors).slice(0, MAX_PROBLEMS);
  return {
    ok: false,
    problems: chosen.map((error) => {
      const at = error.instanceLocation.replace(/^#/, "") || "/";
      return `${at}: ${error.error}`;
    }),
  };
}
