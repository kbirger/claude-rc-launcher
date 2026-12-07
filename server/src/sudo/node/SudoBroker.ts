import type { NodeEventSink } from "../../hosts";

/** The request limit of the hub (600 s) plus one minute, so the hub answers first. */
const DEFAULT_REQUEST_TIMEOUT_MS = 660_000;

export interface SudoRequestInput {
  instanceId: string;
  nonce: string;
  reason?: string;
}

interface Waiter {
  instanceId: string;
  onLink: (url: string) => void;
  resolve: (value: { token: string }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cancel?: () => void;
  /** The hub streams that were open when the request went out. Only they carried the `sudo.request` event. */
  streams: Set<number>;
}

/** The reason when every hub stream that carried a request has closed. No hub can answer it any more. */
export const HUB_LOST = "the hub connection was lost";

/**
 * The sudo requests of the sessions on this node. Each one waits for the hub: first the link to sign in at authentik,
 * then the ID token that proves the approval.
 */
export class SudoBroker {
  private readonly waiting = new Map<string, Waiter>();
  private readonly events: NodeEventSink;
  private readonly requestTimeoutMs: number;
  /** The open event streams of hubs, by a number of this broker. */
  private readonly streams = new Set<number>();
  private lastStream = 0;

  constructor(options: { events: NodeEventSink; requestTimeoutMs?: number }) {
    this.events = options.events;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /**
   * Tells the hub and waits. `onLink` gets the link when the hub sends it. Fails with the reason of the hub, after
   * `requestTimeoutMs`, or when `signal` aborts (the caller went away).
   */
  request(input: SudoRequestInput, onLink: (url: string) => void, signal?: AbortSignal): Promise<{ token: string }> {
    if (signal?.aborted) return Promise.reject(new Error("the request was cancelled"));
    const requestId = crypto.randomUUID();

    return new Promise<{ token: string }>((resolve, reject) => {
      // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
      const timer = setTimeout(() => {
        this.reject(requestId, "no answer from the hub");
      }, this.requestTimeoutMs);
      const waiter: Waiter = {
        instanceId: input.instanceId,
        onLink,
        resolve,
        reject,
        timer,
        streams: new Set(this.streams),
      };

      if (signal) {
        // The caller went away. The hub hears of it, so that it closes the push and drops the row of the request.
        const cancel = () => {
          const waiting = this.take(requestId);
          if (!waiting) return;
          waiting.reject(new Error("the request was cancelled"));
          this.events.publish("sudo.cancel", { requestId });
        };

        signal.addEventListener("abort", cancel, { once: true });

        waiter.cancel = () => {
          signal.removeEventListener("abort", cancel);
        };
      }

      this.waiting.set(requestId, waiter);
      this.events.publish("sudo.request", { requestId, ...input });
    });
  }

  /**
   * A hub opened the event stream of this node. Call the returned function when the stream ends. A request ends with
   * `the hub connection was lost` when every stream that was open at its start has ended, because the event is never
   * sent again. A request that went out with no stream open (the node inside the hub process) waits as before.
   */
  hubStream(): () => void {
    const id = ++this.lastStream;
    this.streams.add(id);

    return () => {
      if (!this.streams.delete(id)) return;

      for (const [requestId, waiter] of [...this.waiting]) {
        if (!waiter.streams.delete(id)) continue;
        if (waiter.streams.size === 0) this.reject(requestId, HUB_LOST);
      }
    };
  }

  /** Whether a request with this id still waits for the hub. */
  isWaiting(requestId: string): boolean {
    return this.waiting.has(requestId);
  }

  /** The hub sent the link. Returns false for an unknown or finished request id. */
  link(requestId: string, url: string): boolean {
    const waiter = this.waiting.get(requestId);
    if (!waiter) return false;
    waiter.onLink(url);
    return true;
  }

  /** The hub sent the token. Returns false for an unknown or finished request id. */
  ticket(requestId: string, token: string): boolean {
    const waiter = this.take(requestId);
    waiter?.resolve({ token });
    return waiter !== undefined;
  }

  /** The request failed. An unknown or finished request id is ignored. */
  reject(requestId: string, reason: string): void {
    this.take(requestId)?.reject(new Error(reason));
  }

  /** Fails every request of an instance, for example when it stops sudo requests. */
  endInstance(instanceId: string, reason: string): void {
    for (const [requestId, waiter] of [...this.waiting]) {
      if (waiter.instanceId === instanceId) this.reject(requestId, reason);
    }
  }

  private take(requestId: string): Waiter | undefined {
    const waiter = this.waiting.get(requestId);
    if (!waiter) return undefined;
    this.waiting.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.cancel?.();
    return waiter;
  }
}
