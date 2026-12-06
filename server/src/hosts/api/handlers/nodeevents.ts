// `GET /events` of a node: the stream that each hub holds open.
import type { Context } from "hono";
import { sseResponse } from "../../../shared/sse";
import { VERSION } from "../../../shared/version";
import type { NodeStreamState } from "../../NodeStreamState";

/** A node accepts at most this many open event connections. */
const MAX_EVENT_CONNECTIONS = 8;

export function nodeEventsRoute(options: {
  events: NodeStreamState;
  keepaliveMs?: number;
  /** Called at each open. The returned function runs when the stream closes. */
  hubStream?: () => () => void;
}) {
  const { events } = options;
  const keepaliveMs = options.keepaliveMs ?? 15_000;
  let open = 0;

  return (context: Context) => {
    if (open >= MAX_EVENT_CONNECTIONS) return context.json({ error: "too many event connections" }, 429);
    open++;
    return sseResponse(context, async (stream) => {
      let unsubscribe = () => {};

      // Only a hub reads this stream. A sudo request that it carried ends when it closes (SudoBroker.hubStream).
      let endHubStream = () => {};

      const timer = setInterval(() => void stream.write(": keepalive\n\n").catch(() => {}), keepaliveMs);
      const done = new Promise<void>((resolve) => {
        stream.onAbort(resolve);
      });

      try {
        // Queue the snapshot and the kept lines, then listen, all without a gap. The stream keeps the order of the writes.
        const first = [
          stream.writeSSE({
            event: "snapshot",
            data: JSON.stringify({
              version: VERSION,
              update: events.snapshotUpdate(),
              sessions: events.latestSessions(),
              instances: events.latestInstances(),
            }),
          }),
        ];
        for (const line of events.lines()) first.push(stream.writeSSE({ event: "log", data: JSON.stringify(line) }));
        // Each message of the node bus is one SSE event: the topic is the event name, the value is the data.
        const subscription = events.bus.all().subscribe((message) => {
          void stream.writeSSE({ event: message.name, data: JSON.stringify(message.value) }).catch(() => {});
        });

        unsubscribe = () => {
          subscription.unsubscribe();
        };

        if (options.hubStream) endHubStream = options.hubStream();
        await Promise.all(first);
        await done;
      } finally {
        clearInterval(timer);
        unsubscribe();
        endHubStream();
        open--;
      }
    });
  };
}
