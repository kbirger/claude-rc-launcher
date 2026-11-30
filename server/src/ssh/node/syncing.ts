import type { Instances } from "../../instances";

// The instances of a node, as both SSH wirings hand them out. A change to an instance updates the SSH parts of it.

/** The methods that start, stop or change an instance. A sync of the SSH parts follows each of them. */
export const CHANGING = new Set(["start", "stop", "pause", "resume", "restart", "update"]);

/**
 * The instances with a sync after each method in `CHANGING`. A decorator, not polling: a change that works is followed
 * by a sync before the answer goes out. A method that is missing stays missing, and the others pass through.
 */
export function syncingInstances(instances: Instances, sync: () => Promise<void>): Instances {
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
