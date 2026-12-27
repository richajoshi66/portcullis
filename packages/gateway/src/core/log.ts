/**
 * Structured JSON logs. Never log tool arguments, results or tokens: identifiers and outcomes
 * only. Tool arguments can hold exactly the secrets and personal data this gateway protects.
 */
type Level = "debug" | "info" | "warn" | "error";
type Field = string | number | boolean | null | undefined;

export function log(
  level: Level,
  message: string,
  fields: Readonly<Record<string, Field>> = {},
): void {
  const line = JSON.stringify({ level, message, ...fields });
  if (level === "error" || level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}
