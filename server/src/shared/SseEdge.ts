/*
 * The edge between an Observable and one server-sent-event response. Each message of the source is one SSE event. A
 * keepalive comment goes out on the scheduler. One close runs for the abort of the client, the end of the source and an
 * error of the source. The edge counts its open streams over every route that uses it.
 */
import type { Context } from "hono";
import type { SSEStreamingApi } from "hono/streaming";
import { Subscription, interval } from "rxjs";
import type { Observable, SchedulerLike } from "rxjs";
import { sseResponse } from "./sse";
import { systemScheduler } from "./TimersScheduler";

export interface SseMessage {
  event: string;
  data: unknown;
}

export interface SseEdgeOptions {
  /** The log name. Without it the edge writes only the failure line of a source error, as `[sse]`. */
  name?: string;
  keepaliveMs?: number;
  scheduler?: SchedulerLike;
  /** More open streams than this give 429 `{ error: "too many event connections" }`. */
  maxOpen?: number;
}

const DEFAULT_KEEPALIVE_MS = 15_000;

export class SseEdge {
  private count = 0;
  private readonly keepaliveMs: number;
  private readonly scheduler: SchedulerLike;

  constructor(private readonly options: SseEdgeOptions) {
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.scheduler = options.scheduler ?? systemScheduler;
  }

  /** The count of open streams. */
  open(): number {
    return this.count;
  }

  /** Serves `source` as one SSE response until the client goes or the source ends. */
  respond(context: Context, source: Observable<SseMessage>): Response {
    const { maxOpen } = this.options;
    if (maxOpen !== undefined && this.count >= maxOpen)
      return context.json({ error: "too many event connections" }, 429);
    // Count the stream before the response starts, so that the cap holds for requests that come at the same time.
    this.count++;
    this.log(`stream opened (${this.count} open)`);
    const openedAt = this.scheduler.now();
    return sseResponse(context, (stream) => this.serve(stream, source, openedAt));
  }

  private async serve(stream: SSEStreamingApi, source: Observable<SseMessage>, openedAt: number): Promise<void> {
    // A closed parent ends each subscription that is added later, so a source that ends at once leaves no timer.
    const subscriptions = new Subscription();

    let close = () => {};

    const done = new Promise<void>((resolve) => {
      close = this.closer(openedAt, subscriptions, resolve);
    });

    // Register the abort before any await, so that an early abort still closes.
    stream.onAbort(close);

    try {
      subscriptions.add(
        interval(this.keepaliveMs, this.scheduler).subscribe(() => {
          void stream.write(": keepalive\n\n").catch(() => {});
        }),
      );
      subscriptions.add(
        source.subscribe({
          next: ({ event, data }) => {
            void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
          },
          error: (error: unknown) => {
            this.logFailure(error);
            close();
          },
          complete: close,
        }),
      );
      await done;
    } finally {
      close();
    }
  }

  /** The function that ends one stream. A second call does nothing. */
  private closer(openedAt: number, subscriptions: Subscription, resolve: () => void): () => void {
    let closed = false;

    return () => {
      if (closed) return;
      closed = true;
      subscriptions.unsubscribe();
      this.count--;
      const seconds = Math.round((this.scheduler.now() - openedAt) / 1000);
      this.log(`stream closed after ${seconds}s (${this.count} open)`);
      resolve();
    };
  }

  private log(line: string): void {
    if (this.options.name === undefined) return;
    console.log(`[${this.options.name}] ${line}`);
  }

  /** The failure line goes out also without a name, so that a source error is never silent. */
  private logFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[${this.options.name ?? "sse"}] stream failed: ${message}`);
  }
}
