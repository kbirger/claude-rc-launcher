import { filter, of } from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { describe, expect, test } from "bun:test";
import { ALL, LIVE, SESSION_POLL, WATCH_WINDOW_MS, pollTriggers, watched } from "../../src/shared/pollTriggers";
import type { Trigger } from "../../src/shared/pollTriggers";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";

const scheduler = () =>
  new TestScheduler((actual, expected) => {
    expect(actual).toEqual(expected);
  });

// The values of the marbles: `f` and `t` for the watch state, `a` and `l` for the triggers.
const flags = Object.fromEntries([
  ["f", false],
  ["t", true],
]);
const scans = Object.fromEntries([
  ["a", ALL],
  ["l", LIVE],
]);

describe("watched", () => {
  test("the first beat sets active and triggers all", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      const beats = cold("a");
      expectObservable(watched(beats, WATCH_WINDOW_MS, testScheduler), "^ 2000ms !").toBe("(ft)", flags);
      const active = watched(beats, WATCH_WINDOW_MS, testScheduler);
      expectObservable(pollTriggers(active, SESSION_POLL, testScheduler), "^ 2000ms !").toBe("a", scans);
    });
  });

  test("a second beat inside the window triggers nothing more", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      // The second beat comes at 10 s. The timers keep their phase: live at 12 s, not at 13 s.
      const beats = cold("a 9999ms b");
      expectObservable(watched(beats, WATCH_WINDOW_MS, testScheduler), "^ 12500ms !").toBe("(ft)", flags);
      const active = watched(beats, WATCH_WINDOW_MS, testScheduler);
      expectObservable(pollTriggers(active, SESSION_POLL, testScheduler), "^ 12500ms !").toBe(
        "a 2999ms l 2999ms l 2999ms l 999ms a 1999ms l",
        scans,
      );
    });
  });

  test("60 s with no beat sets active false", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      // A group of two values takes four frames: the false comes at 60 000.
      expectObservable(watched(cold("a"), WATCH_WINDOW_MS, testScheduler), "^ 70000ms !").toBe("(ft) 59996ms f", flags);
    });
  });

  test("a beat at 59 s keeps it active for another 60 s", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      const beats = cold("a 58999ms b");
      // Still active at 118 s, and false at 119 s: 60 s after the second beat.
      expectObservable(watched(beats, WATCH_WINDOW_MS, testScheduler), "^ 130000ms !").toBe("(ft) 118996ms f", flags);
    });
  });

  test("a beat after a quiet time triggers all again", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      const beats = cold("a 60999ms b");
      expectObservable(watched(beats, WATCH_WINDOW_MS, testScheduler), "^ 61500ms !").toBe(
        "(ft) 59996ms f 999ms t",
        flags,
      );
      // A full scan each 10 s while active, none at the end of the window, and one at once on the beat at 61 s.
      const all = pollTriggers(watched(beats, WATCH_WINDOW_MS, testScheduler), SESSION_POLL, testScheduler).pipe(
        filter((trigger) => trigger.scope === "all"),
      );
      expectObservable(all, "^ 61500ms !").toBe("a 9999ms a 9999ms a 9999ms a 9999ms a 9999ms a 10999ms a", scans);
    });
  });
});

describe("pollTriggers", () => {
  test("passive: one all trigger each 300 s and no live trigger", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      expectObservable(pollTriggers(cold("f", flags), SESSION_POLL, testScheduler), "^ 600000ms !").toBe(
        "300000ms a 299999ms a",
        scans,
      );
    });
  });

  test("active: live each 3 s and all each 10 s", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      // The first all comes at once, when watching starts.
      expectObservable(pollTriggers(cold("t", flags), SESSION_POLL, testScheduler), "^ 10000ms !").toBe(
        "a 2999ms l 2999ms l 2999ms l 999ms a",
        scans,
      );
    });
  });

  test("the end of the window goes back to the passive rate", () => {
    const testScheduler = scheduler();
    testScheduler.run(({ cold, expectObservable }) => {
      // Nothing in the first 30 s after the end, then one all trigger at 300 s.
      expectObservable(pollTriggers(cold("(tf)", flags), SESSION_POLL, testScheduler), "^ 330000ms !").toBe(
        "a 299999ms a",
        scans,
      );
    });
  });

  // The two cases of the old contract of the poll source, on fake timers: a fired trigger, then nothing after the end.
  test("unsubscribe fires nothing more", async () => {
    const passiveAllMs = SESSION_POLL.passiveAllMs;

    const poll = (timers: ReturnType<typeof fakeTimers>) => {
      const got: Trigger[] = [];
      const subscription = pollTriggers(of(false), SESSION_POLL, new TimersScheduler(timers)).subscribe((trigger) =>
        got.push(trigger),
      );
      return { got, subscription };
    };

    const firing = fakeTimers();
    const fired = poll(firing);
    await firing.advance(passiveAllMs);
    expect(fired.got.length).toBeGreaterThanOrEqual(1);
    fired.subscription.unsubscribe();
    expect(firing.pending()).toBe(0);

    const stopped = fakeTimers();
    const quiet = poll(stopped);
    quiet.subscription.unsubscribe();
    expect(stopped.pending()).toBe(0);
    await stopped.advance(passiveAllMs * 2);
    expect(quiet.got).toEqual([]);
    expect(stopped.pending()).toBe(0);
  });
});
