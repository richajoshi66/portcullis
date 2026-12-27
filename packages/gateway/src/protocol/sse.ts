/**
 * An incremental reader for `text/event-stream`, enough of the WHATWG algorithm to pull JSON-RPC
 * messages out of a 2025-era MCP response: `data:` lines joined per event, and the event's `id`.
 * Comments, `event:` and `retry:` are ignored. Chunks may split anywhere, even inside `\r\n`.
 */
export interface SseEvent {
  readonly data: string;
  readonly id: string | null;
}

/** One event as `text/event-stream` text: its id, if any, then one `data:` line per line. */
export function encodeEvent(event: SseEvent): string {
  const id = event.id === null ? "" : `id: ${event.id}\n`;
  const data = event.data
    .split("\n")
    .map((line) => `data: ${line}\n`)
    .join("");
  return `${id}${data}\n`;
}

export class SseReader {
  private buffer = "";
  private data: string[] | null = null;
  private id: string | null = null;

  /** Feed decoded text; returns every event this chunk completed. */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const end = /\r\n|\n|\r/.exec(this.buffer);
      if (end === null) {
        break;
      }
      if (end[0] === "\r" && end.index === this.buffer.length - 1) {
        break; // the "\n" of a "\r\n" may still be on its way
      }
      const line = this.buffer.slice(0, end.index);
      this.buffer = this.buffer.slice(end.index + end[0].length);
      if (line === "") {
        if (this.data !== null) {
          events.push({ data: this.data.join("\n"), id: this.id });
        }
        this.data = null;
        this.id = null;
        continue;
      }
      if (line.startsWith(":")) {
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      if (field === "data") {
        (this.data ??= []).push(value);
      } else if (field === "id" && !value.includes("\0")) {
        this.id = value;
      }
    }
    return events;
  }
}
