import type { NodeClock } from "./NodeClock";

const SILENCE_MS = 45_000;

/**
 * Owns the abort signal of one connection. It aborts when the node stream is silent for 45 seconds, and when the parent
 * signal aborts. Bytes count as activity, keepalive comments included.
 */
export class SilenceGuard {
  private readonly control = new AbortController();
  private lastActivity: number;
  private silent = false;
  private finished = false;
  private readonly stopOnParentAbort = () => {
    this.control.abort();
  };

  constructor(
    private readonly parent: AbortSignal,
    private readonly clock: NodeClock,
  ) {
    this.lastActivity = clock.nowMs();
  }

  get signal(): AbortSignal {
    return this.control.signal;
  }

  /** True when the guard aborted the connection because of silence. */
  get timedOut(): boolean {
    return this.silent;
  }

  start(): void {
    this.parent.addEventListener("abort", this.stopOnParentAbort, { once: true });
    void this.watch();
  }

  touch(): void {
    this.lastActivity = this.clock.nowMs();
  }

  release(): void {
    this.finished = true;
    this.parent.removeEventListener("abort", this.stopOnParentAbort);
    this.control.abort();
  }

  private async watch(): Promise<void> {
    for (;;) {
      const rest = SILENCE_MS - (this.clock.nowMs() - this.lastActivity);

      if (rest <= 0) {
        this.silent = true;
        this.control.abort();
        return;
      }

      await this.clock.wait(rest, this.control.signal);
      if (this.finished || this.control.signal.aborted) return;
    }
  }
}
