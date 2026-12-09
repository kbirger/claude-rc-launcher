// `GET /events` of a node: the stream that each hub holds open.
import type { Context } from "hono";
import { defer, filter, finalize, map } from "rxjs";
import type { Observable } from "rxjs";
import { snapshotThenChanges } from "../../../shared/snapshotThenChanges";
import { SseEdge } from "../../../shared/SseEdge";
import type { SseMessage } from "../../../shared/SseEdge";
import type { Timers } from "../../../shared/timers";
import { TimersScheduler, systemScheduler } from "../../../shared/TimersScheduler";
import type { NodeStreamState } from "../../NodeStreamState";
import { isWireMessage } from "../../nodeTopics";

/** A node accepts at most this many open event connections. */
const MAX_EVENT_CONNECTIONS = 8;

export interface NodeEventsOptions {
  events: Pick<NodeStreamState, "bus" | "snapshot" | "lines">;
  keepaliveMs?: number;
  /** The timers of the keepalive. Default: real timers. */
  timers?: Timers;
  /** Called at each open. The returned function runs when the stream closes. */
  hubStream?: () => () => void;
}

/** The snapshot and the kept lines, as the state is now. */
function firstMessages(events: NodeEventsOptions["events"]): SseMessage[] {
  return [
    { event: "snapshot", data: events.snapshot() },
    ...events.lines().map((line) => ({ event: "log", data: line })),
  ];
}

/**
 * The messages of one stream: the snapshot and the kept lines, then each message of a wire topic of the node bus, all
 * without a gap. The topic is the event name and the value is the data. A local topic never leaves the node.
 */
function nodeSource(options: NodeEventsOptions): Observable<SseMessage> {
  const { events, hubStream } = options;
  const changes = events.bus.all().pipe(
    filter(isWireMessage),
    map((message): SseMessage => ({ event: message.name, data: message.value })),
  );

  return defer(() => {
    // Only a hub reads this stream. A sudo request that it carried ends when it closes (SudoBroker.hubStream).
    const endHubStream = hubStream?.() ?? (() => {});
    // The snapshot is read at subscribe time, inside the pipe: a throw there is an error, and `finalize` still runs.
    return snapshotThenChanges(() => firstMessages(events), changes).pipe(finalize(endHubStream));
  });
}

export function nodeEventsRoute(options: NodeEventsOptions) {
  const { keepaliveMs, timers } = options;
  const scheduler = timers ? new TimersScheduler(timers) : systemScheduler;
  const edge = new SseEdge({ maxOpen: MAX_EVENT_CONNECTIONS, keepaliveMs, scheduler });
  const source = nodeSource(options);
  return (context: Context): Response => edge.respond(context, source);
}
