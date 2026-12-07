import { throwError } from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { describe, expect, test } from "bun:test";
import { whileWatched } from "../../src/shared/whileWatched";

const scheduler = () =>
  new TestScheduler((actual, expected) => {
    expect(actual).toEqual(expected);
  });

describe("whileWatched", () => {
  test("the first subscriber starts the beats, at once", () => {
    scheduler().run(({ cold, hot, expectObservable, expectSubscriptions }) => {
      const beats = cold("-b-b-b-b-b-b-b-b");
      const source = hot("--x--y--z--");
      const watched = source.pipe(whileWatched<string>(beats));
      expectObservable(watched, "---^---!").toBe("-----y");
      expectSubscriptions(beats.subscriptions).toBe("---^---!");
    });
  });

  test("a second subscriber shares the beats", () => {
    scheduler().run(({ cold, hot, expectObservable, expectSubscriptions }) => {
      const beats = cold("-b-b-b-b-b-b-b-b");
      const source = hot("--x--y--z--");
      const watched = source.pipe(whileWatched<string>(beats));
      expectObservable(watched, "^---!").toBe("--x");
      expectObservable(watched, "---^-----!").toBe("-----y--z");
      expectSubscriptions(beats.subscriptions).toBe("^--------!");
    });
  });

  test("the last unsubscribe ends the beats, and a new subscriber starts them again", () => {
    scheduler().run(({ cold, hot, expectObservable, expectSubscriptions }) => {
      const beats = cold("-b-b-b-b-b-b-b-b");
      const source = hot("--x--y--z--");
      const watched = source.pipe(whileWatched<string>(beats));
      expectObservable(watched, "^--!").toBe("--x");
      expectObservable(watched, "------^--!").toBe("--------z");
      expectSubscriptions(beats.subscriptions).toBe(["^--!", "------^--!"]);
    });
  });

  test("the end of the source ends the stream and the beats", () => {
    scheduler().run(({ cold, hot, expectObservable, expectSubscriptions }) => {
      const beats = cold("-b-b-b-b-b-b-b-b");
      const source = hot("--x--|");
      expectObservable(source.pipe(whileWatched<string>(beats))).toBe("--x--|");
      expectSubscriptions(beats.subscriptions).toBe("^----!");
    });
  });

  test("an error of the beats at subscribe time ends the stream before it subscribes to the source", () => {
    scheduler().run(({ cold, expectObservable, expectSubscriptions }) => {
      // A marble error comes on a frame of the scheduler. throwError errors during the subscribe call itself.
      const beats = throwError(() => "error");
      const source = cold("--x--y");
      expectObservable(source.pipe(whileWatched<string>(beats))).toBe("#");
      expectSubscriptions(source.subscriptions).toBe([]);
    });
  });
});
