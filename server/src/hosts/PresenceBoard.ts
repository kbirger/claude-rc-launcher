import type { Presence } from "../shared/presence";
import type { NodeCallbacks } from "./NodeCallbacks";
import type { NodeClock } from "./NodeClock";

export interface PresenceDetail {
  version?: string;
  reason?: string;
}

/** True when the stored entry already says this. A host with no entry has no presence yet. */
function isSamePresence(old: Presence | undefined, status: Presence["status"], detail: PresenceDetail): boolean {
  return old?.status === status && old.version === detail.version && old.reason === detail.reason;
}

/** The last presence of each host. Publishing a change tells the callbacks, and `online` and `offline` get their own call. */
export class PresenceBoard {
  private readonly entries = new Map<string, Presence>();

  constructor(
    private readonly callbacks: NodeCallbacks,
    private readonly clock: NodeClock,
  ) {}

  list(): Presence[] {
    return [...this.entries.values()];
  }

  statusOf(host: string): Presence["status"] | undefined {
    return this.entries.get(host)?.status;
  }

  forget(host: string): void {
    this.entries.delete(host);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Does nothing when `signal` is aborted or when the host already has this presence. */
  publish(host: string, signal: AbortSignal, status: Presence["status"], detail: PresenceDetail = {}): void {
    if (signal.aborted) return;
    const old = this.entries.get(host);
    if (isSamePresence(old, status, detail)) return;
    const entry: Presence = {
      host,
      status,
      ...(detail.version !== undefined ? { version: detail.version } : {}),
      ...(detail.reason !== undefined ? { reason: detail.reason } : {}),
      at: this.clock.now().toISOString(),
    };
    this.entries.set(host, entry);
    this.callbacks.presence(entry);
    this.announceTransition(host, old?.status, status);
  }

  private announceTransition(host: string, before: Presence["status"] | undefined, after: Presence["status"]): void {
    if (after === "online" && before !== "online") this.callbacks.online(host);
    else if (after !== "online" && before === "online") this.callbacks.offline(host);
  }
}
