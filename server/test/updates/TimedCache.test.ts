import { describe, expect, test } from "bun:test";
import { TimedCache } from "../../src/updates/TimedCache";

function setup(options: { ttlMs?: number; failBackoffMs?: number } = {}) {
  let now = 1_000_000;
  let calls = 0;
  let next: number | Error = 1;
  const errors: string[] = [];
  const cache = new TimedCache<number>({
    load: () => {
      calls++;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    now: () => now,
    ttlMs: options.ttlMs ?? 100,
    failBackoffMs: options.failBackoffMs ?? 50,
    onError: (message) => errors.push(message),
  });
  return {
    cache,
    errors,
    calls: () => calls,
    advance: (ms: number) => {
      now += ms;
    },
    set: (value: number | Error) => {
      next = value;
    },
  };
}

describe("TimedCache", () => {
  test("a fresh value is served without a read, a stale one is read again", async () => {
    const harness = setup();
    expect(await harness.cache.get()).toBe(1);
    harness.set(2);
    harness.advance(99);
    expect(await harness.cache.get()).toBe(1);
    harness.advance(1);
    expect(await harness.cache.get()).toBe(2);
    expect(harness.calls()).toBe(2);
    expect(harness.cache.loadedAt()).toBe(1_000_100);
  });

  test("concurrent calls share one read, and refresh shares it too", async () => {
    const harness = setup();
    const results = await Promise.all([harness.cache.get(), harness.cache.get(), harness.cache.refresh()]);
    expect(results).toEqual([1, 1, 1]);
    expect(harness.calls()).toBe(1);
  });

  test("a failure with nothing cached gives undefined and keeps the error", async () => {
    const harness = setup();
    harness.set(new Error("down"));
    expect(await harness.cache.get()).toBeUndefined();
    expect(harness.cache.lastError()).toBeInstanceOf(Error);
    expect(harness.errors).toEqual(["down"]);
    expect(harness.cache.inFailureBackoff()).toBe(true);
  });

  test("a failure serves the last value and waits out the backoff", async () => {
    const harness = setup();
    await harness.cache.get();
    harness.advance(100);
    harness.set(new Error("down"));
    expect(await harness.cache.get()).toBe(1);
    harness.advance(49);
    expect(await harness.cache.get()).toBe(1);
    expect(harness.calls()).toBe(2);
    harness.advance(1);
    harness.set(3);
    expect(await harness.cache.get()).toBe(3);
    expect(harness.cache.lastError()).toBeUndefined();
  });

  test("refresh reads a fresh value again", async () => {
    const harness = setup();
    await harness.cache.get();
    harness.set(5);
    expect(await harness.cache.refresh()).toBe(5);
    expect(harness.cache.peek()).toBe(5);
  });

  test("a broken logger does not change the answer", async () => {
    const cache = new TimedCache<number>({
      load: () => Promise.reject(new Error("down")),
      onError: () => {
        throw new Error("logger");
      },
    });
    expect(await cache.get()).toBeUndefined();
  });

  test("isRecent counts the backoff from a given time, and no time is never recent", () => {
    const harness = setup();
    expect(harness.cache.isRecent(undefined)).toBe(false);
    expect(harness.cache.isRecent(1_000_000 - 49)).toBe(true);
    expect(harness.cache.isRecent(1_000_000 - 50)).toBe(false);
  });
});
