/**
 * Reading a server's tool list out of its answer to `tools/list`. The gateway learns each tool's
 * input schema from the list the agent actually receives, then checks calls against it.
 */
import type { JsonRpcId } from "./mcp.ts";

export interface ListedTool {
  readonly name: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<Record<string, unknown>> | null;
  /** The whole object as listed: what is pinned, hashed and shown to the agent. */
  readonly definition: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** One listed tool, or `null` without a name or an object schema. */
export function readTool(value: unknown): ListedTool | null {
  if (!isRecord(value) || typeof value["name"] !== "string" || value["name"] === "") {
    return null;
  }
  const schema = value["inputSchema"];
  if (!isRecord(schema)) {
    return null;
  }
  return {
    name: value["name"],
    title: text(value["title"]),
    description: text(value["description"]),
    inputSchema: schema,
    annotations: isRecord(value["annotations"]) ? value["annotations"] : null,
    definition: value,
  };
}

/**
 * The tools in a JSON-RPC response to request `id`, or `null` if `message` is not that response
 * or carries no tool list. Entries without a name or an object schema are left out: they are
 * never pinned, and never shown to the agent.
 */
export function readToolList(message: unknown, id: JsonRpcId): readonly ListedTool[] | null {
  if (!isRecord(message) || message["id"] !== id || !isRecord(message["result"])) {
    return null;
  }
  const tools = message["result"]["tools"];
  if (!Array.isArray(tools)) {
    return null;
  }
  return tools.map(readTool).filter((tool): tool is ListedTool => tool !== null);
}

/**
 * The same response with its tool list replaced. Only call it on a message `readToolList`
 * accepted; everything else in the message (cursors, `_meta`) is kept.
 */
export function withTools(
  message: Readonly<Record<string, unknown>>,
  tools: readonly Readonly<Record<string, unknown>>[],
): Record<string, unknown> {
  const result = message["result"] as Record<string, unknown>;
  return { ...message, result: { ...result, tools } };
}
