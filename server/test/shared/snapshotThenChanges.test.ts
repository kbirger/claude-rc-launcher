import { Subject } from "rxjs";
import { describe, expect, test } from "bun:test";
import { snapshotThenChanges } from "../../src/shared/snapshotThenChanges";
import type { SseMessage } from "../../src/shared/SseEdge";

const message = (event: string, data: unknown = null): SseMessage => ({ event, data });

describe("snapshotThenChanges", () => {
  test("the snapshot comes first, then the changes", () => {
    const changes = new Subject<SseMessage>();
    const got: SseMessage[] = [];
    const subscription = snapshotThenChanges(() => [message("snapshot"), message("log", 1)], changes).subscribe(
      (item) => got.push(item),
    );
    changes.next(message("update", 2));
    expect(got).toEqual([message("snapshot"), message("log", 1), message("update", 2)]);
    subscription.unsubscribe();
  });

  test("a change published during snapshot() comes after the snapshot", () => {
    const changes = new Subject<SseMessage>();
    const got: SseMessage[] = [];

    const snapshot = () => {
      changes.next(message("update", "during"));
      return [message("snapshot")];
    };

    const subscription = snapshotThenChanges(snapshot, changes).subscribe((item) => got.push(item));
    changes.next(message("update", "after"));
    expect(got).toEqual([message("snapshot"), message("update", "during"), message("update", "after")]);
    subscription.unsubscribe();
  });

  test("the snapshot is read at subscribe time, not at creation", () => {
    const changes = new Subject<SseMessage>();
    let state = "first";
    const source = snapshotThenChanges(() => [message("snapshot", state)], changes);
    state = "second";
    const got: SseMessage[] = [];
    const subscription = source.subscribe((item) => got.push(item));
    expect(got).toEqual([message("snapshot", "second")]);
    subscription.unsubscribe();
  });

  test("unsubscribe ends the subscription to the changes", () => {
    const changes = new Subject<SseMessage>();
    const subscription = snapshotThenChanges(() => [message("snapshot")], changes).subscribe(() => {});
    expect(changes.observed).toBe(true);
    subscription.unsubscribe();
    expect(changes.observed).toBe(false);
  });

  test("changes that end at once still let the snapshot out, then the stream ends", () => {
    const changes = new Subject<SseMessage>();
    changes.complete();
    const got: SseMessage[] = [];
    let completed = false;

    snapshotThenChanges(() => [message("snapshot")], changes).subscribe({
      next: (item) => got.push(item),
      complete: () => (completed = true),
    });

    expect([got, completed]).toEqual([[message("snapshot")], true]);
  });

  test("a throw in snapshot() is an error, and it ends the subscription to the changes", () => {
    const changes = new Subject<SseMessage>();
    const errors: unknown[] = [];

    snapshotThenChanges(() => {
      throw new Error("boom");
    }, changes).subscribe({ error: (error: unknown) => errors.push(error) });

    expect(errors).toEqual([new Error("boom")]);
    expect(changes.observed).toBe(false);
  });
});
