import type { Context } from "hono";
import { map, merge } from "rxjs";
import type { Observable } from "rxjs";
import type { HubBus, HubTopics } from "../hosts";
import type { TopicName } from "../shared/MessageBus";
import type { Presence } from "../shared/presence";
import { snapshotThenChanges } from "../shared/snapshotThenChanges";
import { SseEdge } from "../shared/SseEdge";
import type { Timers } from "../shared/timers";
import { TimersScheduler, systemScheduler } from "../shared/TimersScheduler";
import type { UpdateLog } from "./UpdateLog";
import type { UpdateRecord } from "./UpdateRecord";
import type { HubSnapshot, HubStreamEvents } from "#contracts/hubEvents";
import type { StreamMessage } from "#contracts/stream";

/** The names of the bus topics whose value fits `Value`. */
type TopicCarrying<Value> = {
  [Name in TopicName<HubTopics>]: HubTopics[Name] extends Value ? Name : never;
}[TopicName<HubTopics>];

/**
 * What the hub stream reports on: the update entries, the output lines of the updates and the presence of the nodes.
 * The sources give the state for the snapshot. The bus gives each change.
 */
export interface HubEventSources {
  record: Pick<UpdateRecord, "list">;
  updateLog?: Pick<UpdateLog, "all"> | undefined;
  presence?: { list(): Presence[] } | undefined;
  bus: Pick<HubBus, "on">;
  keepaliveMs?: number | undefined;
  /** The timers of the keepalive. Default: real timers. */
  timers?: Timers | undefined;
}

/**
 * The hub stream: a snapshot, then `update`, `log` and `presence` events. The browser route and the CLI route share one
 * edge, so the count of open streams in the log lines covers both.
 */
export class HubEventsService {
  private readonly edge: SseEdge;
  private readonly source: Observable<StreamMessage<HubStreamEvents>>;

  constructor(private readonly sources: HubEventSources) {
    const scheduler = sources.timers ? new TimersScheduler(sources.timers) : systemScheduler;
    this.edge = new SseEdge({ name: "events", keepaliveMs: sources.keepaliveMs, scheduler });
    this.source = snapshotThenChanges(() => [{ event: "snapshot", data: this.snapshot() }], this.changes());
  }

  /** Serves one stream until the client goes. The subscriptions and the keepalive end with it. */
  respond(context: Context): Response {
    return this.edge.respond(context, this.source);
  }

  private snapshot(): HubSnapshot {
    const { record, updateLog, presence } = this.sources;
    return { updates: record.list(), logs: updateLog?.all() ?? {}, presence: presence?.list() ?? [] };
  }

  /** The three topics of the bus, each as its event. */
  private changes(): Observable<StreamMessage<HubStreamEvents>> {
    return merge(
      this.topic("update", "update.entry"),
      this.topic("log", "update.log"),
      this.topic("presence", "host.presence"),
    );
  }

  /** One topic of the bus as the messages of one event. A renamed event or a data type that does not fit fails the typecheck. */
  private topic<Event extends Exclude<keyof HubStreamEvents, "snapshot">>(
    event: Event,
    name: TopicCarrying<HubStreamEvents[Event]>,
  ): Observable<StreamMessage<HubStreamEvents>> {
    return this.sources.bus
      .on(name)
      .pipe(map((data): StreamMessage<HubStreamEvents> => ({ event, data }) as StreamMessage<HubStreamEvents>));
  }
}
