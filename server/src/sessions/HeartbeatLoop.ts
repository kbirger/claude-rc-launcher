import type { HubBus } from "../hosts";
import { realTimers } from "../shared/PollSource";
import type { Timers } from "../shared/PollSource";
import type { Presence } from "../shared/presence";
import type { HostList } from "./hostlist";

export const BEAT_MS = 20_000;
const CALL_TIMEOUT_MS = 3_000;

export interface BeatLoop {
  opened(): void;
  closed(): void;
  viewers(): number;
  stop(): void;
}

export interface BeatOptions {
  registry: Pick<HostList, "list" | "get">;
  presence: { list(): Presence[] };
  /** Gives the changes of the presence: a host that comes online gets a beat at once. */
  bus: Pick<HubBus, "subscribe">;
  local: { beat(): void };
  intervalMs?: number;
  timers?: Timers;
  /** The heartbeat route of the nodes. */
  path?: string;
}

/** True for a node that is online and is not this host: the hub tells it that somebody watches. */
function isRemoteOnline(item: Presence): boolean {
  return item.status === "online" && item.host !== "local";
}

/**
 * The beat of the hub. While at least one viewer is open it beats at once and then every interval: the local flag, and
 * every online node. A node that comes online during that time gets a beat at once. One loop serves all viewers.
 */
export class HeartbeatLoop implements BeatLoop {
  private count = 0;
  private handle: unknown;
  private stopped = false;
  private readonly every: number;
  private readonly path: string;
  private readonly timers: Timers;
  private readonly off: () => void;

  constructor(private readonly options: BeatOptions) {
    this.every = options.intervalMs ?? BEAT_MS;
    this.path = options.path ?? "/api/sessions/watch";
    this.timers = options.timers ?? realTimers;
    this.off = options.bus.subscribe("host.presence", (item) => {
      if (this.count > 0 && !this.stopped && isRemoteOnline(item)) this.send(item.host);
    });
  }

  opened(): void {
    if (this.stopped) return;
    this.count++;
    if (this.count !== 1) return;
    this.beat();
    this.schedule();
  }

  closed(): void {
    if (this.count === 0) return;
    this.count--;
    if (this.count === 0) this.cancelTimer();
  }

  viewers(): number {
    return this.count;
  }

  stop(): void {
    this.stopped = true;
    this.count = 0;
    this.off();
    this.cancelTimer();
  }

  private send(id: string): void {
    const entry = this.options.registry.get(id);
    if (!entry) return;

    // A failed call is ignored: the next beat tries again.
    try {
      void Promise.resolve(entry.client.call("POST", this.path, { json: {}, timeoutMs: CALL_TIMEOUT_MS })).catch(
        () => {},
      );
    } catch {}
  }

  private beat(): void {
    this.options.local.beat();
    for (const item of this.options.presence.list()) if (isRemoteOnline(item)) this.send(item.host);
  }

  private schedule(): void {
    this.handle = this.timers.setTimeout(() => {
      this.handle = undefined;
      if (this.count === 0 || this.stopped) return;
      this.beat();
      this.schedule();
    }, this.every);
  }

  private cancelTimer(): void {
    if (this.handle !== undefined) this.timers.clearTimeout(this.handle);
    this.handle = undefined;
  }
}
