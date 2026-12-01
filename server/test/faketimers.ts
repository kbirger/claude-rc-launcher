import type { Timers } from "../src/shared/PollSource";

interface Entry {
  id: number;
  at: number;
  fn: () => void;
}

export function fakeTimers(
  start = 0,
): Timers & { now(): number; advance(ms: number): Promise<void>; pending(): number } {
  let now = start;
  let nextId = 1;
  const entries = new Map<number, Entry>();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      entries.set(id, { id, at: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      entries.delete(handle as number);
    },
    pending: () => entries.size,
    async advance(ms) {
      const target = now + ms;

      for (;;) {
        let due: Entry | undefined;

        for (const entry of entries.values()) {
          if (entry.at <= target && (!due || entry.at < due.at || (entry.at === due.at && entry.id < due.id)))
            due = entry;
        }

        if (!due) break;
        entries.delete(due.id);
        now = Math.max(now, due.at);
        due.fn();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      now = target;
    },
  };
}
