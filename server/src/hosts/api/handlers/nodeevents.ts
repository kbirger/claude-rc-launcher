// `GET /events` of a node: the stream that each hub holds open.
import type { Context } from "hono";
import { concat, defer, finalize, from, map } from "rxjs";
import type { Observable } from "rxjs";
import { SseEdge } from "../../../shared/SseEdge";
import type { SseMessage } from "../../../shared/SseEdge";
import { VERSION } from "../../../shared/version";
import type { NodeStreamState } from "../../NodeStreamState";

/** A node accepts at most this many open event connections. */
const MAX_EVENT_CONNECTIONS = 8;

export interface NodeEventsOptions {
  events: NodeStreamState;
  keepaliveMs?: number;
  /** Called at each open. The returned function runs when the stream closes. */
  hubStream?: () => () => void;
}

/** The snapshot and the kept lines, as the state is now. */
function firstMessages(events: NodeStreamState): SseMessage[] {
  const snapshot = {
    version: VERSION,
    update: events.snapshotUpdate(),
    sessions: events.latestSessions(),
    instances: events.latestInstances(),
  };
  return [{ event: "snapshot", data: snapshot }, ...events.lines().map((line) => ({ event: "log", data: line }))];
}

/**
 * The messages of one stream: the snapshot and the kept lines, then each message of the node bus, all without a gap.
 * The topic is the event name and the value is the data.
 */
function nodeSource(options: NodeEventsOptions): Observable<SseMessage> {
  const { events, hubStream } = options;
  const all = events.bus.all().pipe(map((message): SseMessage => ({ event: message.name, data: message.value })));

  return defer(() => {
    // Only a hub reads this stream. A sudo request that it carried ends when it closes (SudoBroker.hubStream).
    const endHubStream = hubStream?.() ?? (() => {});
    return concat(from(firstMessages(events)), all).pipe(finalize(endHubStream));
  });
}

export function nodeEventsRoute(options: NodeEventsOptions) {
  const edge = new SseEdge({ maxOpen: MAX_EVENT_CONNECTIONS, keepaliveMs: options.keepaliveMs });
  const source = nodeSource(options);
  return (context: Context): Response => edge.respond(context, source);
}
