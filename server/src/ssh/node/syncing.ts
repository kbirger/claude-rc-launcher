import type { Instances } from "../../instances";

// The instances of a node, as both SSH wirings hand them out. A change to an instance updates the SSH parts of it.

/** The methods that start, stop or change an instance. A sync of the SSH parts follows each of them. */
export const CHANGING = new Set(["start", "stop", "pause", "resume", "restart", "update"]);

/**
 * The instances with a sync after each method in `CHANGING`. A decorator, not polling: a change that works is followed
 * by a sync before the answer goes out. A method that is missing stays missing, and the others pass through.
 */
export function withSync(instances: Instances, sync: () => Promise<void>): Instances {
  return new Proxy(instances, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof property !== "string" || !CHANGING.has(property)) return method;

      return async (...args: unknown[]) => {
        const result = await method(...args);
        await sync();
        return result;
      };
    },
  });
}

/** The sync of the SSH parts of a node: one reconcile at a time, in the order of the calls. */
export interface SerialSync {
  /** Queues a reconcile and resolves when it is done. It never rejects: a failure is one log line. */
  sync: () => Promise<void>;
  /** Resolves when every reconcile that is queued now is done. */
  settled: () => Promise<void>;
}

/** Runs `reconcile` one call at a time. Both SSH wirings use it, so the chain and its log line are in one place. */
export function serialSync(reconcile: () => Promise<void>, log: (line: string) => void): SerialSync {
  let chain: Promise<void> = Promise.resolve();

  return {
    sync: () => {
      chain = chain.then(async () => {
        try {
          await reconcile();
        } catch (error) {
          log(`ssh controls: cannot update: ${error instanceof Error ? error.message : String(error)}`);
        }
      });

      return chain;
    },
    settled: () => chain,
  };
}
