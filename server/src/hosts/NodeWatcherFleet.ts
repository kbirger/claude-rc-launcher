import type { Presence } from "../shared/presence";
import type { UpdateLog } from "../updates";
import type { HostRegistry } from "./HostRegistry";
import { HostStreamWatcher } from "./HostStreamWatcher";
import type { NodeWatcherCallbacks } from "./NodeCallbacks";
import { NodeCallbacks } from "./NodeCallbacks";
import type { NodeClockOptions } from "./NodeClock";
import { NodeClock } from "./NodeClock";
import { PresenceBoard } from "./PresenceBoard";

const CRASH_WAIT_MS = 30_000;

type Registry = Pick<HostRegistry, "list" | "get" | "onChange">;

/** The stop call of a fleet that did not start. */
function notListening(): void {
  // nothing to stop
}

export interface NodeWatcherFleetOptions extends NodeWatcherCallbacks, NodeClockOptions {
  registry: Registry;
  log: UpdateLog;
}

/**
 * One watcher for each host of the registry (except `local`). It starts a watcher when a host is added, stops it when
 * the host is removed, and starts it again after a crash.
 */
export class NodeWatcherFleet {
  private readonly clock: NodeClock;
  private readonly callbacks: NodeCallbacks;
  private readonly board: PresenceBoard;
  private readonly running = new Map<string, AbortController>();
  private readonly windowEnders = new Map<string, () => void>();
  private stopListening: () => void = notListening;

  constructor(private readonly options: NodeWatcherFleetOptions) {
    this.clock = new NodeClock(options);
    this.callbacks = new NodeCallbacks(options);
    this.board = new PresenceBoard(this.callbacks, this.clock);
  }

  /** Starts a watcher for every host of the registry and for every host that comes later. */
  start(): void {
    // A rename keeps the id and the client, so the stream stays open.
    this.stopListening = this.options.registry.onChange((change) => {
      if (change.type === "added") this.startHost(change.id);
      else if (change.type === "removed") this.stopHost(change.id);
    });

    for (const entry of this.options.registry.list()) this.startHost(entry.host.id);
  }

  presence(): Presence[] {
    return this.board.list();
  }

  endRestarting(host: string): void {
    if (this.board.statusOf(host) === "restarting") this.windowEnders.get(host)?.();
  }

  stop(): void {
    this.stopListening();
    for (const control of this.running.values()) control.abort();
    this.running.clear();
    this.windowEnders.clear();
    this.board.clear();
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
    this.board.forget(host);
    this.callbacks.removed(host);
  }

  // A watcher that crashes publishes an error, waits and starts again.
  private async supervise(host: string, control: AbortController): Promise<void> {
    while (!control.signal.aborted) {
      try {
        await this.newWatcher(host, control.signal).run();
        return;
      } catch {
        this.board.publish(host, control.signal, "error", { reason: "bad response" });
        await this.clock.wait(CRASH_WAIT_MS, control.signal);
      }
    }
  }

  private newWatcher(host: string, signal: AbortSignal): HostStreamWatcher {
    const watcher = new HostStreamWatcher({
      host,
      signal,
      board: this.board,
      callbacks: this.callbacks,
      clock: this.clock,
      log: this.options.log,
      clientOf: (id) => this.options.registry.get(id)?.client,
    });
    this.windowEnders.set(host, () => {
      watcher.endRestartWindow();
    });
    return watcher;
  }
}
