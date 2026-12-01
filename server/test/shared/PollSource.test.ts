import { describe, expect, test } from "bun:test";
import { PollSource, PASSIVE_ALL_MS } from "../../src/shared/PollSource";
import type { Trigger } from "../../src/shared/PollSource";
import { fakeTimers } from "../faketimers";
import { sourceContract } from "./PollSource.contract";

sourceContract("PollSource", (timers) => ({
  source: new PollSource({ timers }),
  change: () => Promise.resolve(),
}));

describe("PollSource", () => {
  const setup = () => {
    const timers = fakeTimers();
    const source = new PollSource({ timers });
    const got: Trigger[] = [];
    source.start((trigger) => got.push(trigger));
    return { timers, source, got };
  };

  test("passive: one all trigger each 300 s and no live trigger", async () => {
    const { timers, got } = setup();
    await timers.advance(600_000);
    expect(got).toEqual([{ scope: "all" }, { scope: "all" }]);
  });

  test("active: live each 3 s and all each 10 s", async () => {
    const { timers, source, got } = setup();
    source.setActive(true);
    await timers.advance(10_000);
    expect(got.filter((trigger) => trigger.scope === "live").length).toBe(3);
    expect(got.filter((trigger) => trigger.scope === "all").length).toBe(1);
  });

  test("setActive(false) goes back to the passive rate", async () => {
    const { timers, source, got } = setup();
    source.setActive(true);
    source.setActive(false);
    await timers.advance(30_000);
    expect(got).toEqual([]);
    await timers.advance(PASSIVE_ALL_MS);
    expect(got.length).toBe(1);
  });

  test("setActive with the same value twice arms no second timer", () => {
    const { timers, source } = setup();
    source.setActive(true);
    const armed = timers.pending();
    source.setActive(true);
    expect(timers.pending()).toBe(armed);
  });
});
