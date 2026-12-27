import { describe, expect, it } from "vitest";

import type { AuditEvent } from "../../src/audit/event.ts";
import { queueSink } from "../../src/ports/cloudflare/queue-sink.ts";

describe("queueSink", () => {
  it("sends each event to the queue as JSON", async () => {
    const sent: { body: unknown; options: unknown }[] = [];
    const queue = {
      send: (body: unknown, options: unknown) => {
        sent.push({ body, options });
        return Promise.resolve();
      },
    } as unknown as Queue<AuditEvent>;
    const event = { id: "e1" } as unknown as AuditEvent;
    await queueSink(queue)(event);
    expect(sent).toEqual([{ body: event, options: { contentType: "json" } }]);
  });
});
