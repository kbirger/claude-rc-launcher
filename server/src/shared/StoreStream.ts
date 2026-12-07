/*
 * The browser stream of a hub store: `snapshot` with the whole answer, then one `host` event for each change of one
 * host. A store reset (a host added or removed) sends a new `snapshot`. Each open stream is one viewer, so the nodes
 * work fast only while somebody looks.
 */
import type { Context } from "hono";
import { Observable, defer, finalize, map } from "rxjs";
import { snapshotThenChanges } from "./snapshotThenChanges";
import { SseEdge } from "./SseEdge";
import type { SseMessage } from "./SseEdge";
import type { Timers } from "./timers";
import { TimersScheduler, realScheduler } from "./TimersScheduler";

type StoreChange<Part> = { type: "host"; part: Part } | { type: "reset" };

export interface StreamedStore<Part> {
  answer(): unknown;
  /** Calls `listener` with each change of the store, from the hub bus. The result ends the subscription. */
  changes(listener: (change: StoreChange<Part>) => void): () => void;
}
export interface Viewers {
  opened(): void;
  closed(): void;
}
export interface StoreStreamOptions<Part> {
  /** The name in the log lines. */
  name: string;
  store: StreamedStore<Part>;
  viewers: Viewers;
  keepaliveMs?: number;
  timers?: Timers;
}

export class StoreStream<Part> {
  private readonly edge: SseEdge;
  private readonly source: Observable<SseMessage>;

  constructor(options: StoreStreamOptions<Part>) {
    const { name, keepaliveMs, timers } = options;
    this.edge = new SseEdge({ name, keepaliveMs, scheduler: timers ? new TimersScheduler(timers) : realScheduler });
    this.source = StoreStream.sourceOf(options);
  }

  readonly handle = (context: Context): Response => this.edge.respond(context, this.source);

  /** The answer of the store, then its changes. Each subscription is one viewer. */
  private static sourceOf<Part>({ store, viewers }: StoreStreamOptions<Part>): Observable<SseMessage> {
    const changes = new Observable<StoreChange<Part>>((subscriber) =>
      store.changes((change) => {
        subscriber.next(change);
      }),
    ).pipe(
      map((change): SseMessage =>
        change.type === "host" ? { event: "host", data: change.part } : { event: "snapshot", data: store.answer() },
      ),
    );

    return defer(() => {
      viewers.opened();
      return snapshotThenChanges(() => [{ event: "snapshot", data: store.answer() }], changes);
    }).pipe(
      finalize(() => {
        viewers.closed();
      }),
    );
  }
}
