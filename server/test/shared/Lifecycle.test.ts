import { expect, test } from "bun:test";
import { Lifecycle } from "../../src/shared/Lifecycle";

const recorded = (log: string[]) => (name: string) => ({
  start: () => void log.push(`+${name}`),
  stop: () => void log.push(`-${name}`),
});

test("starts and stops in the two stated orders", async () => {
  const log: string[] = [];
  const part = recorded(log);
  const life = new Lifecycle({
    parts: { a1: part("a1"), b1: part("b1") },
    startOrder: ["a1", "b1"],
    stopOrder: ["a1", "b1"],
  });

  await life.start();
  life.stop();
  expect(log).toEqual(["+a1", "+b1", "-a1", "-b1"]);
});

test("waits for each start before the next", async () => {
  const log: string[] = [];
  const slow = {
    start: async () => {
      await Bun.sleep(5);
      log.push("slow");
    },
  };
  const life = new Lifecycle({
    parts: { slow, next: { start: () => void log.push("next") } },
    startOrder: ["slow", "next"],
    stopOrder: [],
  });

  await life.start();
  expect(log).toEqual(["slow", "next"]);
});

test("refuses a part that no order names", () => {
  expect(() => new Lifecycle({ parts: { a1: { stop: () => undefined } }, startOrder: [], stopOrder: [] })).toThrow(
    "a1",
  );
  expect(() => new Lifecycle({ parts: { b1: { start: () => undefined } }, startOrder: [], stopOrder: [] })).toThrow(
    "b1",
  );
});
