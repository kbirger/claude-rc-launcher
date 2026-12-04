const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms) as { unref?: () => void };
    timer.unref?.();
  });

export interface NodeClockOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Time, waiting and chance for the watchers. Tests replace all three. */
export class NodeClock {
  private readonly clock: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly chance: () => number;

  constructor(options: NodeClockOptions) {
    this.clock = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? defaultSleep;
    this.chance = options.random ?? Math.random;
  }

  now(): Date {
    return this.clock();
  }

  nowMs(): number {
    return this.clock().getTime();
  }

  random(): number {
    return this.chance();
  }

  /** Resolves after `ms`, or at once when `signal` aborts. Leaves no listener behind. */
  wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const onAbort = () => {
        resolve();
      };

      signal.addEventListener("abort", onAbort, { once: true });
      void this.sleep(ms).then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }
}
