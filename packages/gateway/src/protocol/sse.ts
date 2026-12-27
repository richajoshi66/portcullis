/**
 * An incremental reader for `text/event-stream`, enough of the WHATWG algorithm to pull JSON-RPC
 * messages out of a 2025-era MCP response: `data:` lines joined per event, everything else
 * (comments, `event:`, `id:`, `retry:`) ignored. Chunks may split anywhere, even inside `\r\n`.
 */
export class SseReader {
  private buffer = "";
  private data: string[] | null = null;

  /** Feed decoded text; returns the data of every event this chunk completed. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const events: string[] = [];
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
          events.push(this.data.join("\n"));
        }
        this.data = null;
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
      }
    }
    return events;
  }
}
