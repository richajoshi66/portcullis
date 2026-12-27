/** Audit events leave the request path through a queue, so writing them adds no latency. */
import type { AuditEvent } from "../../audit/event.ts";
import type { AuditSink } from "../audit.ts";

export function queueSink(queue: Queue<AuditEvent>): AuditSink {
  return async (event) => {
    await queue.send(event, { contentType: "json" });
  };
}
