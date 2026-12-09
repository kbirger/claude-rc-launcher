/*
 * The browser stream of a hub store: `snapshot` with the whole answer, then one `host` event for each change of one
 * host. A store reset (a host added or removed) sends a new `snapshot`. Each open stream goes through `watched`, so the
 * nodes work fast only while somebody looks.
 */
import type { Context } from "hono";
import { identity, map } from "rxjs";
import type { MonoTypeOperatorFunction, Observable } from "rxjs";
import { snapshotThenChanges } from "./snapshotThenChanges";
import { SseEdge } from "./SseEdge";
import type { SseMessage } from "./SseEdge";
import type { Timers } from "./timers";
import { TimersScheduler, systemScheduler } from "./TimersScheduler";
import type { StoreStreamEvents, StreamMessage } from "#contracts/stream";

type StoreChange<Part> = { type: "host"; part: Part } | { type: "reset" };

export interface StreamedStore<Snapshot, Part> {
  answer(): Snapshot;
  /** Each change of the store, from the hub bus. */
  changes: Observable<StoreChange<Part>>;
}
export interface StoreStreamOptions<Snapshot, Part> {
  /** The name in the log lines. */
  name: string;
  store: StreamedStore<Snapshot, Part>;
  /** Each stream goes through it: the beats of the viewers. Default: no beat. */
  watched?: MonoTypeOperatorFunction<SseMessage>;
  keepaliveMs?: number;
  timers?: Timers;
}

export class StoreStream<Snapshot, Part> {
  private readonly edge: SseEdge;
  private readonly source: Observable<SseMessage>;

  constructor(options: StoreStreamOptions<Snapshot, Part>) {
    const { name, keepaliveMs, timers } = options;
    this.edge = new SseEdge({ name, keepaliveMs, scheduler: timers ? new TimersScheduler(timers) : systemScheduler });
    this.source = StoreStream.sourceOf(options);
  }

  readonly handle = (context: Context): Response => this.edge.respond(context, this.source);

  /** The answer of the store, then its changes. Each subscription is one viewer. */
  private static sourceOf<Snapshot, Part>({
    store,
    watched,
  }: StoreStreamOptions<Snapshot, Part>): Observable<SseMessage> {
    type Message = StreamMessage<StoreStreamEvents<Snapshot, Part>>;
    const changes = store.changes.pipe(
      map((change): Message =>
        change.type === "host" ? { event: "host", data: change.part } : { event: "snapshot", data: store.answer() },
      ),
    );

    return snapshotThenChanges<Message>(() => [{ event: "snapshot", data: store.answer() }], changes).pipe(
      watched ?? identity,
    );
  }
}
