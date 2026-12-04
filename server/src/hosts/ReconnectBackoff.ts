import type { NodeClock } from "./NodeClock";

const WAITS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const JITTER = 0.2;

/** Waits that grow after each failed connection and start again after a good one. */
export class ReconnectBackoff {
  private attempt = 0;

  constructor(private readonly clock: NodeClock) {}

  reset(): void {
    this.attempt = 0;
  }

  /** The next wait in milliseconds, with up to 20 percent of jitter. */
  next(): number {
    const base = WAITS_MS[Math.min(this.attempt++, WAITS_MS.length - 1)];
    return base * (1 + JITTER * this.clock.random());
  }
}
