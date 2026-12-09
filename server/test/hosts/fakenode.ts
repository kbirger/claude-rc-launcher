// A fake clock and a fake node with an event stream, for the tests of the node watchers.
import { HostError } from "../../src/hosts/client";
import type { HostClient } from "../../src/hosts/client";
import type { SseEvent } from "../../src/shared/ssereader";

export { HostError };

/** Lets the pending promises run. */
export const flush = async () => {
  for (let step = 0; step < 4; step++) await new Promise((resolve) => setImmediate(resolve));
};

/** The start of every test clock. */
export const T0 = Date.UTC(2026, 10, 10, 10, 0, 0);

export class Clock {
  nowMs = T0;
  timers: { at: number; fn: () => void }[] = [];
  now = () => new Date(this.nowMs);
  sleep = (ms: number) => new Promise<void>((resolve) => this.timers.push({ at: this.nowMs + ms, fn: resolve }));
  async advance(ms: number) {
    const end = this.nowMs + ms;

    for (;;) {
      await flush();
      const due = this.timers.filter((timer) => timer.at <= end).sort((first, second) => first.at - second.at)[0] as
        { at: number; fn: () => void } | undefined;
      if (!due) break;
      this.timers.splice(this.timers.indexOf(due), 1);
      this.nowMs = Math.max(this.nowMs, due.at);
      due.fn();
    }

    this.nowMs = end;
    await flush();
  }
}

/** One open event stream of a fake node. The test pushes events, closes it or fails it. */
export class Conn {
  queue: SseEvent[] = [];
  wake?: () => void;
  closed = false;
  error?: Error;
  constructor(
    public signal: AbortSignal,
    private onActivity?: () => void,
  ) {}
  get aborted() {
    return this.signal.aborted;
  }
  push(event: string, data: unknown) {
    this.queue.push({ event, data: JSON.stringify(data) });
    this.onActivity?.();
    this.wake?.();
  }
  snapshot(version = "1.0.0", update: unknown = null) {
    this.push("snapshot", { version, update });
  }
  keepalive() {
    this.onActivity?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  fail(error: Error) {
    this.error = error;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<SseEvent> {
    for (;;) {
      if (this.signal.aborted) return;
      if (this.error) throw this.error;

      const next = this.queue.shift();

      if (next) {
        yield next;
        continue;
      }

      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

/** A node whose client opens a `Conn` for each stream, or fails with the next of `failures`. */
export class FakeNode {
  conns: Conn[] = [];
  opens: number[] = [];
  failures: Error[] = [];
  constructor(private clock: Clock) {}
  client: HostClient = {
    call: () => Promise.resolve({ status: 200, body: {} }),
    stream: (_path, options) => {
      this.opens.push(this.clock.nowMs);
      const failure = this.failures.shift();
      if (failure) return Promise.reject(failure);
      const conn = new Conn(options?.signal ?? new AbortController().signal, options?.onActivity);
      this.conns.push(conn);
      return Promise.resolve(conn);
    },
  };
  get last() {
    return this.conns[this.conns.length - 1];
  }
}
