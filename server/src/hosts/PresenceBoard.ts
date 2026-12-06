import type { Presence } from "../shared/presence";
import type { HubBus } from "./hubTopics";
import type { NodeClock } from "./NodeClock";

export interface PresenceDetail {
  version?: string;
  reason?: string;
}

/** True when the stored entry already says this. A host with no entry has no presence yet. */
function isSamePresence(old: Presence | undefined, status: Presence["status"], detail: PresenceDetail): boolean {
  return old?.status === status && old.version === detail.version && old.reason === detail.reason;
}

/** The last presence of each host. A change goes on the hub bus as `host.presence`, then `host.online` or `host.offline`. */
export class PresenceBoard {
  private readonly entries = new Map<string, Presence>();

  constructor(
    private readonly bus: Pick<HubBus, "publish">,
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
    this.bus.publish("host.presence", entry);
    this.announceTransition(host, old?.status, status);
  }

  private announceTransition(host: string, before: Presence["status"] | undefined, after: Presence["status"]): void {
    if (after === "online" && before !== "online") this.bus.publish("host.online", { host });
    else if (after !== "online" && before === "online") this.bus.publish("host.offline", { host });
  }
}
