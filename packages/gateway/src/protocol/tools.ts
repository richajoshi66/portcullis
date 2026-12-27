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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The tools in a JSON-RPC response to request `id`, or `null` if `message` is not that response
 * or carries no tool list. Entries without a name or an object schema are left out: a call to
 * them then fails as a call to an unknown tool.
 */
export function readToolList(message: unknown, id: JsonRpcId): readonly ListedTool[] | null {
  if (!isRecord(message) || message["id"] !== id || !isRecord(message["result"])) {
    return null;
  }
  const tools = message["result"]["tools"];
  if (!Array.isArray(tools)) {
    return null;
  }
  const listed: ListedTool[] = [];
  for (const tool of tools) {
    if (!isRecord(tool) || typeof tool["name"] !== "string" || tool["name"] === "") {
      continue;
    }
    const schema = tool["inputSchema"];
    if (!isRecord(schema)) {
      continue;
    }
    listed.push({
      name: tool["name"],
      title: text(tool["title"]),
      description: text(tool["description"]),
      inputSchema: schema,
      annotations: isRecord(tool["annotations"]) ? tool["annotations"] : null,
    });
  }
  return listed;
}
