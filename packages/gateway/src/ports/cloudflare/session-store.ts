/**
 * Sessions in Durable Objects: one object per session key, so every isolate in every location
 * reads and grows the same labels. An object handles one request at a time and its storage
 * calls are atomic between awaits, so two answers tainting at once cannot lose a label. An
 * alarm deletes a session's storage once it has expired.
 */
import { DurableObject } from "cloudflare:workers";

import { expiresAt, taint, use, type SessionState, type Step } from "../../policy/session.ts";
import type { Sessions } from "../sessions.ts";

export class SessionObject extends DurableObject {
  private async apply(
    step: (previous: SessionState | null) => Step,
    idleMs: number,
  ): Promise<readonly string[]> {
    const previous = (await this.ctx.storage.get<SessionState>("state")) ?? null;
    const next = step(previous);
    if (next.store !== null) {
      await this.ctx.storage.put({ state: next.store, idleMs });
      await this.ctx.storage.setAlarm(expiresAt(next.store, idleMs));
    }
    return next.labels;
  }

  labels(idleMs: number): Promise<readonly string[]> {
    return this.apply((previous) => use(previous, Date.now(), idleMs), idleMs);
  }

  async taint(taints: readonly string[], idleMs: number): Promise<void> {
    await this.apply((previous) => taint(previous, taints, Date.now(), idleMs), idleMs);
  }

  override async alarm(): Promise<void> {
    const state = await this.ctx.storage.get<SessionState>("state");
    const idleMs = await this.ctx.storage.get<number>("idleMs");
    if (state === undefined || idleMs === undefined || Date.now() >= expiresAt(state, idleMs)) {
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ctx.storage.setAlarm(expiresAt(state, idleMs));
  }
}

export function durableSessions(namespace: DurableObjectNamespace<SessionObject>): Sessions {
  const session = (key: string) => namespace.get(namespace.idFromName(key));
  return {
    labels: (key, idleMs) => session(key).labels(idleMs),
    taint: (key, taints, idleMs) => session(key).taint(taints, idleMs),
  };
}
