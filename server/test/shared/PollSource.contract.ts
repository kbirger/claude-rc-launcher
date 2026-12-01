import { describe, expect, test } from "bun:test";
import { ACTIVE_ALL_MS, PASSIVE_ALL_MS } from "../../src/shared/PollSource";
import type { ChangeSource, Trigger } from "../../src/shared/PollSource";
import { fakeTimers } from "../faketimers";

export function sourceContract(
  name: string,
  make: (timers: ReturnType<typeof fakeTimers>) => { source: ChangeSource; change: () => Promise<void> },
): void {
  describe(name, () => {
    test("fires a trigger after a change", async () => {
      const timers = fakeTimers();
      const { source, change } = make(timers);
      const got: Trigger[] = [];
      source.start((trigger) => got.push(trigger));
      await change();
      await timers.advance(PASSIVE_ALL_MS);
      expect(got.length).toBeGreaterThanOrEqual(1);
      source.stop();
    });

    test("fires nothing after stop()", async () => {
      const timers = fakeTimers();
      const { source } = make(timers);
      const got: Trigger[] = [];
      source.start((trigger) => got.push(trigger));
      source.stop();
      await timers.advance(PASSIVE_ALL_MS * 2);
      expect(got).toEqual([]);
      expect(timers.pending()).toBe(0);
    });

    test("setActive(true) makes triggers come sooner", async () => {
      const count = async (active: boolean) => {
        const timers = fakeTimers();
        const { source, change } = make(timers);
        let fired = 0;
        source.start(() => fired++);
        source.setActive(active);
        await change();
        await timers.advance(ACTIVE_ALL_MS * 3);
        source.stop();
        return fired;
      };

      expect(await count(true)).toBeGreaterThan(await count(false));
    });
  });
}
