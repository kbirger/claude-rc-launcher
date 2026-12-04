import type { Presence } from "../shared/presence";
import type { SseEvent } from "../shared/ssereader";
import type { UpdateLog } from "../updates";
import type { HostClient } from "./client";
import { HostError } from "./client";
import type { NodeCallbacks } from "./NodeCallbacks";
import type { NodeClock } from "./NodeClock";
import { NodeLogMirror } from "./NodeLogMirror";
import type { PresenceBoard, PresenceDetail } from "./PresenceBoard";
import { ReconnectBackoff } from "./ReconnectBackoff";
import { RestartWindow } from "./RestartWindow";
import { SilenceGuard } from "./SilenceGuard";
import { StreamEventRouter } from "./StreamEventRouter";

const STABLE_MS = 30_000; // a stream that stayed up this long counts as a good connection

export interface HostStreamWatcherDeps {
  host: string;
  signal: AbortSignal;
  board: PresenceBoard;
  callbacks: NodeCallbacks;
  clock: NodeClock;
  log: UpdateLog;
  clientOf(host: string): HostClient | undefined;
}

/** How a connection ended: the failure class, and when its last snapshot came. */
interface ConnectionEnd {
  failureClass: string | undefined;
  snapshotAt: number | undefined;
}

/**
 * The loop of one host: it opens the event stream of the node, routes the events, turns a drop into a presence and
 * waits before it connects again. A fresh watcher starts with a clean state.
 */
export class HostStreamWatcher {
  private readonly restart: RestartWindow;
  private readonly mirror: NodeLogMirror;
  private readonly backoff: ReconnectBackoff;

  constructor(private readonly deps: HostStreamWatcherDeps) {
    this.restart = new RestartWindow(deps.clock);
    this.mirror = new NodeLogMirror(deps.host, deps.log);
    this.backoff = new ReconnectBackoff(deps.clock);
  }

  /** The restart window is over: `restarting` becomes `offline`. */
  endRestartWindow(): void {
    const detail = this.restart.end();
    if (this.deps.board.statusOf(this.deps.host) === "restarting") this.publish("offline", detail);
  }

  async run(): Promise<void> {
    while (!this.deps.signal.aborted) {
      const client = this.deps.clientOf(this.deps.host);
      if (!client) return;
      const end = await this.connect(client);
      if (this.isStopped()) return;
      this.recordDrop(end);
      await this.waitBeforeRetry();
    }
  }

  // A function, so that TypeScript does not narrow `signal.aborted`: it changes during an await.
  private isStopped(): boolean {
    return this.deps.signal.aborted;
  }

  private publish(status: Presence["status"], detail: PresenceDetail = {}): void {
    this.deps.board.publish(this.deps.host, this.deps.signal, status, detail);
  }

  private async connect(client: HostClient): Promise<ConnectionEnd> {
    const guard = new SilenceGuard(this.deps.signal, this.deps.clock);
    guard.start();
    this.endWindowWhenDue(guard.signal);
    const router = this.newRouter();
    let failure: string | undefined;

    try {
      const events = await client.stream("/api/events", {
        signal: guard.signal,
        onActivity: () => {
          guard.touch();
        },
      });
      this.mirror.startConnection();
      await this.route(events, router);
    } catch (error) {
      failure = error instanceof HostError ? error.reason : "bad response";
    } finally {
      guard.release();
    }

    return { failureClass: failure ?? (guard.timedOut ? "timeout" : undefined), snapshotAt: router.snapshotAt };
  }

  private newRouter(): StreamEventRouter {
    return new StreamEventRouter({
      host: this.deps.host,
      clock: this.deps.clock,
      callbacks: this.deps.callbacks,
      mirror: this.mirror,
      restart: this.restart,
      publish: (status, detail) => {
        this.publish(status, detail);
      },
    });
  }

  private async route(events: AsyncIterable<SseEvent>, router: StreamEventRouter): Promise<void> {
    for await (const event of events) {
      if (this.deps.signal.aborted) break;
      router.handle(event);
    }
  }

  // A connect attempt that is still running at the end of the restart window must not keep `restarting`.
  private endWindowWhenDue(connection: AbortSignal): void {
    const rest = this.restart.remainingMs();
    if (rest === undefined || this.deps.board.statusOf(this.deps.host) !== "restarting") return;
    void this.deps.clock.wait(rest, connection).then(() => {
      if (!connection.aborted && this.deps.board.statusOf(this.deps.host) === "restarting") this.endRestartWindow();
    });
  }

  private recordDrop(end: ConnectionEnd): void {
    const goodConnection = end.snapshotAt !== undefined && this.deps.clock.nowMs() - end.snapshotAt >= STABLE_MS;
    if (goodConnection) this.backoff.reset();
    const change = this.restart.presenceAfterDrop(end.failureClass);
    this.publish(change.status, change.detail);
  }

  // A node in the restart window turns `offline` when the window ends.
  private async waitBeforeRetry(): Promise<void> {
    const { signal, clock, board, host } = this.deps;
    let ms = this.backoff.next();
    const rest = board.statusOf(host) === "restarting" ? this.restart.remainingMs() : undefined;

    if (rest !== undefined && rest < ms) {
      await clock.wait(rest, signal);
      if (signal.aborted) return;
      this.endRestartWindow();
      ms -= rest;
    }

    await clock.wait(ms, signal);
  }
}
