import type { SSEStreamingApi } from "hono/streaming";
import type { HubBus } from "../hosts";
import type { Presence } from "../shared/presence";
import type { UpdateLog } from "./UpdateLog";
import type { UpdateRecord } from "./UpdateRecord";

const DEFAULT_KEEPALIVE_MS = 15_000;

/**
 * What the hub stream reports on: the update entries, the output lines of the updates and the presence of the nodes.
 * The sources give the state for the snapshot. The bus gives each change.
 */
export interface HubEventSources {
  record: Pick<UpdateRecord, "list">;
  updateLog?: Pick<UpdateLog, "all"> | undefined;
  presence?: { list(): Presence[] } | undefined;
  bus: Pick<HubBus, "subscribe">;
  keepaliveMs?: number | undefined;
}

/**
 * The hub stream: a snapshot, then `update`, `log` and `presence` events. The browser route and the CLI route share one
 * service, so the count of open streams in the log lines covers both.
 */
export class HubEventsService {
  private openStreams = 0;

  constructor(private readonly sources: HubEventSources) {}

  /** Serves one stream until the client goes. The listeners and the keepalive timer end with it. */
  async serve(stream: SSEStreamingApi): Promise<void> {
    const openedAt = Date.now();
    this.openStreams++;
    console.log(`[events] stream opened (${this.openStreams} open)`);
    const send = (event: string, data: unknown) =>
      void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
    // Listen before reading the state so a change in between is not lost (a duplicate is fine: the client replaces by host).
    const stopListening = this.listen(send);

    const timer = setInterval(
      () => void stream.write(": keepalive\n\n").catch(() => {}),
      this.sources.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
    );
    const close = this.closer(openedAt, timer, stopListening);

    const done = new Promise<void>((resolve) => {
      stream.onAbort(() => {
        close();
        resolve();
      });
    });

    try {
      await stream.writeSSE({ event: "snapshot", data: JSON.stringify(this.snapshot()) });
      await done;
    } finally {
      close();
    }
  }

  private snapshot() {
    const { record, updateLog, presence } = this.sources;
    return { updates: record.list(), logs: updateLog?.all() ?? {}, presence: presence?.list() ?? [] };
  }

  /** Subscribes to the three topics of the bus. The result removes every subscription. */
  private listen(send: (event: string, data: unknown) => void): () => void {
    const { bus } = this.sources;
    const offs = [
      bus.subscribe("update.entry", (updateEntry) => {
        send("update", updateEntry);
      }),
      bus.subscribe("update.log", (event) => {
        send("log", event);
      }),
      bus.subscribe("host.presence", (item) => {
        send("presence", item);
      }),
    ];

    return () => {
      for (const off of offs) off();
    };
  }

  /** The function that ends a stream. A second call does nothing. */
  private closer(openedAt: number, timer: ReturnType<typeof setInterval>, stopListening: () => void): () => void {
    let closed = false;

    return () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      stopListening();
      this.openStreams--;
      console.log(
        `[events] stream closed after ${Math.round((Date.now() - openedAt) / 1000)}s (${this.openStreams} open)`,
      );
    };
  }
}
