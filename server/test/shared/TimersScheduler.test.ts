import { interval, take } from "rxjs";
import { describe, expect, test } from "bun:test";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";

describe("TimersScheduler", () => {
  test("interval fires at each period", async () => {
    const fake = fakeTimers();
    const scheduler = new TimersScheduler(fake, () => fake.now());
    const seen: number[] = [];
    interval(3000, scheduler)
      .pipe(take(3))
      .subscribe(() => seen.push(fake.now()));
    await fake.advance(9000);
    expect(seen).toEqual([3000, 6000, 9000]);
  });

  test("unsubscribe leaves no timer", async () => {
    const fake = fakeTimers();
    const scheduler = new TimersScheduler(fake, () => fake.now());
    const subscription = interval(3000, scheduler).subscribe();
    await fake.advance(3000);
    expect(fake.pending()).toBe(1);
    subscription.unsubscribe();
    expect(fake.pending()).toBe(0);
  });

  test("an action that reschedules itself runs again", async () => {
    const fake = fakeTimers();
    const scheduler = new TimersScheduler(fake, () => fake.now());
    const runs: number[] = [];
    scheduler.schedule(
      function (this: { schedule(state: number, delay: number): unknown }, count = 0) {
        runs.push(count);
        if (count < 2) this.schedule(count + 1, 100);
      },
      100,
      0,
    );
    await fake.advance(300);
    expect(runs).toEqual([0, 1, 2]);
  });

  test("now() reads the given clock", async () => {
    const fake = fakeTimers(500);
    const scheduler = new TimersScheduler(fake, () => fake.now());
    expect(scheduler.now()).toBe(500);
    await fake.advance(250);
    expect(scheduler.now()).toBe(750);
  });

  test("an action cancelled before it is due never runs", async () => {
    const fake = fakeTimers();
    const scheduler = new TimersScheduler(fake, () => fake.now());
    let ran = false;
    const action = scheduler.schedule(() => {
      ran = true;
    }, 100);
    action.unsubscribe();
    await fake.advance(500);
    expect(ran).toBe(false);
    expect(fake.pending()).toBe(0);
  });
});
