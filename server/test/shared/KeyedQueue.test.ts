import { describe, expect, test } from "bun:test";
import { KeyedQueue } from "../../src/shared/KeyedQueue";

async function refusal(work: Promise<unknown> | undefined): Promise<Error> {
  try {
    await work;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }

  throw new Error("the work was not refused");
}

/** Lets the queued work start. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("KeyedQueue", () => {
  test("work of one key runs one after the other", async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    const held = gate();

    const first = queue.run("alice", async () => {
      order.push("a start");
      await held.promise;
      order.push("a end");
    });
    const second = queue.run("alice", () => {
      order.push("b");
      return Promise.resolve();
    });
    await settle();
    expect(order).toEqual(["a start"]);

    held.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["a start", "a end", "b"]);
  });

  test("a failure goes to its caller and does not stop the next work", async () => {
    const queue = new KeyedQueue();
    const failed = queue.run("alice", () => Promise.reject(new Error("boom")));
    const next = queue.run("alice", () => Promise.resolve("ok"));

    expect((await refusal(failed)).message).toContain("boom");
    expect(await next).toBe("ok");
  });

  test("keys do not wait for each other", async () => {
    const queue = new KeyedQueue();
    const held = gate();
    const slow = queue.run("alice", () => held.promise);

    expect(await queue.run("bob", () => Promise.resolve("bob done"))).toBe("bob done");
    held.open();
    await slow;
  });

  test("the key is no longer busy when its last work ends", async () => {
    const queue = new KeyedQueue();
    const held = gate();
    const run = queue.run("alice", () => held.promise);
    expect(queue.isBusy("alice")).toBe(true);

    held.open();
    await run;
    // The cleanup runs a tick after the work.
    await settle();
    expect(queue.isBusy("alice")).toBe(false);
  });
});
