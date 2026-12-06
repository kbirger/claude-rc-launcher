/*
 * The browser stream of a hub store: `snapshot` with the whole answer, then one `host` event for each change of one
 * host. A store reset (a host added or removed) sends a new `snapshot`. Each open stream is one viewer, so the nodes
 * work fast only while somebody looks.
 */
import type { Context } from "hono";
import { realTimers } from "./PollSource";
import type { Timers } from "./PollSource";
import { sseResponse } from "./sse";

export interface StreamedStore<Part> {
  answer(): unknown;
  /** Calls `listener` with each change of the store, from the hub bus. The result ends the subscription. */
  changes(listener: (change: { type: "host"; part: Part } | { type: "reset" }) => void): () => void;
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
  private open = 0;
  private readonly keepaliveMs: number;
  private readonly timers: Timers;

  constructor(private readonly o: StoreStreamOptions<Part>) {
    this.keepaliveMs = o.keepaliveMs ?? 15_000;
    this.timers = o.timers ?? realTimers;
  }

  readonly handle = (context: Context): Response =>
    sseResponse(context, async (stream) => {
      const openedAt = Date.now();
      const send = (event: string, data: unknown) =>
        void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
      let timer: unknown;

      let off = () => {};

      // One close for the abort and for the end of the handler: the viewer count must not drift.
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) this.timers.clearTimeout(timer);
        timer = undefined;
        off();
        this.o.viewers.closed();
        this.open--;
        console.log(
          `[${this.o.name}] stream closed after ${Math.round((Date.now() - openedAt) / 1000)}s (${this.open} open)`,
        );
      };

      // Register the abort before any await, so that an early abort still runs close().
      const done = new Promise<void>((resolve) => {
        stream.onAbort(() => {
          close();
          resolve();
        });
      });

      try {
        this.open++;
        console.log(`[${this.o.name}] stream opened (${this.open} open)`);
        this.o.viewers.opened();
        // Listen before reading the answer, so that a change in between is not lost (a duplicate is fine: the client replaces by host).
        off = this.o.store.changes((change) => {
          change.type === "host" ? send("host", change.part) : send("snapshot", this.o.store.answer());
        });

        const keepalive = () => {
          timer = this.timers.setTimeout(() => {
            if (closed) return;
            void stream.write(": keepalive\n\n").catch(() => {});
            keepalive();
          }, this.keepaliveMs);
        };

        keepalive();
        await stream.writeSSE({ event: "snapshot", data: JSON.stringify(this.o.store.answer()) });
        await done;
      } finally {
        close();
      }
    });
}
