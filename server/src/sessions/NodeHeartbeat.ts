/*
 * The hub heartbeat. While at least one viewer is open, the hub tells every node that somebody watches: a POST to the
 * heartbeat route of each online node and a direct beat on the local flag. One shared beat serves all viewers.
 */
import { ReplaySubject, filter, interval, merge, startWith, takeUntil, tap } from "rxjs";
import type { MonoTypeOperatorFunction, SchedulerLike } from "rxjs";
import type { HubBus } from "../hosts";
import type { Presence } from "../shared/presence";
import type { SseMessage } from "../shared/SseEdge";
import { systemScheduler } from "../shared/TimersScheduler";
import { whileWatched } from "../shared/whileWatched";
import type { HostList } from "./hostlist";

export const BEAT_MS = 20_000;
const CALL_TIMEOUT_MS = 3_000;

export interface NodeHeartbeatOptions {
  registry: Pick<HostList, "get">;
  presence: { list(): Presence[] };
  /** Gives the changes of the presence: a host that comes online gets a beat at once. */
  bus: Pick<HubBus, "on">;
  local: { beat(): void };
  intervalMs?: number;
  scheduler?: SchedulerLike;
  /** The heartbeat route of the nodes. */
  path?: string;
}

/** True for a node that is online and is not this host: the hub tells it that somebody watches. */
function isRemoteOnline(item: Presence): boolean {
  return item.status === "online" && item.host !== "local";
}

export class NodeHeartbeat {
  /** Each stream that goes through this operator is one viewer. */
  readonly watched: MonoTypeOperatorFunction<SseMessage>;
  private readonly path: string;
  /** Replays the stop, so that a stream that opens after stop() starts no beat. */
  private readonly stopped = new ReplaySubject<void>(1);

  constructor(private readonly options: NodeHeartbeatOptions) {
    this.path = options.path ?? "/api/sessions/watch";
    const every = options.intervalMs ?? BEAT_MS;
    const scheduler = options.scheduler ?? systemScheduler;
    // The first beat runs at subscribe time, not on a timer of delay 0, so that the first viewer gets it at once.
    const ticks = interval(every, scheduler).pipe(
      startWith(0),
      tap(() => {
        this.beat();
      }),
    );
    const cameOnline = options.bus.on("host.presence").pipe(
      filter(isRemoteOnline),
      tap((item) => {
        this.send(item.host);
      }),
    );

    this.watched = whileWatched(merge(ticks, cameOnline).pipe(takeUntil(this.stopped)));
  }

  /** Ends the beats, also while a stream is open. */
  stop(): void {
    this.stopped.next();
    this.stopped.complete();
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
}
