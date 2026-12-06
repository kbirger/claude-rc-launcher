import type { Presence } from "../shared/presence";
import type { UpdateLog } from "../updates";
import type { HostRegistry } from "./HostRegistry";
import type { HostStreamWatcher } from "./HostStreamWatcher";
import type { HubBus } from "./hubTopics";
import type { NodeClock } from "./NodeClock";
import type { PresenceBoard } from "./PresenceBoard";

const CRASH_WAIT_MS = 30_000;

type Registry = Pick<HostRegistry, "list" | "get">;

/** The stop call of a fleet that did not start. */
function notListening(): void {
  // nothing to stop
}

/** Makes the watcher of one host. The fleet calls it for each host, and again after a crash. */
export type WatcherFactory = (watch: {
  host: string;
  signal: AbortSignal;
}) => Pick<HostStreamWatcher, "run" | "endRestartWindow">;

export interface NodeWatcherFleetOptions {
  registry: Registry;
  log: Pick<UpdateLog, "clear">;
  clock: Pick<NodeClock, "wait">;
  /** Gives `hosts.changed`, and gets `host.removed` when a host leaves the registry. */
  bus: Pick<HubBus, "publish" | "subscribe">;
  board: Pick<PresenceBoard, "list" | "statusOf" | "forget" | "clear" | "publish">;
  createWatcher: WatcherFactory;
}

/**
 * One watcher for each host of the registry (except `local`). It starts a watcher when a host is added, stops it when
 * the host is removed, and starts it again after a crash.
 */
export class NodeWatcherFleet {
  private readonly running = new Map<string, AbortController>();
  private readonly windowEnders = new Map<string, () => void>();
  private stopListening: () => void = notListening;

  constructor(private readonly options: NodeWatcherFleetOptions) {}

  /** Starts a watcher for every host of the registry and for every host that comes later. */
  start(): void {
    // A rename keeps the id and the client, so the stream stays open.
    this.stopListening = this.options.bus.subscribe("hosts.changed", (change) => {
      if (change.type === "added") this.startHost(change.id);
      else if (change.type === "removed") this.stopHost(change.id);
    });

    for (const entry of this.options.registry.list()) this.startHost(entry.host.id);
  }

  presence(): Presence[] {
    return this.options.board.list();
  }

  endRestarting(host: string): void {
    if (this.options.board.statusOf(host) === "restarting") this.windowEnders.get(host)?.();
  }

  stop(): void {
    this.stopListening();
    for (const control of this.running.values()) control.abort();
    this.running.clear();
    this.windowEnders.clear();
    this.options.board.clear();
  }

  private startHost(host: string): void {
    if (host === "local" || this.running.has(host)) return;
    const control = new AbortController();
    this.running.set(host, control);
    void this.supervise(host, control)
      .catch(() => {})
      .finally(() => {
        if (this.running.get(host) === control) this.running.delete(host);
      });
  }

  private stopHost(host: string): void {
    this.running.get(host)?.abort();
    this.running.delete(host);
    this.windowEnders.delete(host);
    this.options.log.clear(host);
    this.options.board.forget(host);
    this.options.bus.publish("host.removed", { host });
  }

  // A watcher that crashes publishes an error, waits and starts again.
  private async supervise(host: string, control: AbortController): Promise<void> {
    while (!control.signal.aborted) {
      try {
        await this.newWatcher(host, control.signal).run();
        return;
      } catch {
        this.options.board.publish(host, control.signal, "error", { reason: "bad response" });
        await this.options.clock.wait(CRASH_WAIT_MS, control.signal);
      }
    }
  }

  private newWatcher(host: string, signal: AbortSignal): ReturnType<WatcherFactory> {
    const watcher = this.options.createWatcher({ host, signal });
    this.windowEnders.set(host, () => {
      watcher.endRestartWindow();
    });

    return watcher;
  }
}
