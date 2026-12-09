import { expect } from "bun:test";

/** Awaits a promise that must reject and returns the error. A promise that resolves fails the test. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }

  throw new Error("expected the promise to reject, but it resolved");
}

/**
 * Awaits a promise that must reject and checks the message of the error, like `rejects.toThrow(expected)`. A string
 * must be part of the message. A pattern must match it. With no `expected`, any error passes.
 */
export async function rejectsWith(promise: Promise<unknown>, expected?: string | RegExp): Promise<Error> {
  const error = await rejection(promise);
  if (typeof expected === "string") expect(error.message).toContain(expected);
  else if (expected !== undefined) expect(error.message).toMatch(expected);

  return error;
}

/** An AsyncIterable of the given items. A fake that has to give an async stream (for example the lines of a file) uses it. */
export function asyncItems<Item>(items: Iterable<Item>): AsyncIterable<Item> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = items[Symbol.iterator]() as Iterator<Item, undefined>;
      return { next: () => Promise.resolve(iterator.next()) };
    },
  };
}

/** Like `asyncItems`, and after the last item the next read rejects with `error`. A fake uses it for a read that fails half way. */
export function asyncItemsThenFail<Item>(items: Iterable<Item>, error: Error): AsyncIterable<Item> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = items[Symbol.iterator]() as Iterator<Item, undefined>;

      return {
        next: () => {
          const step = iterator.next();
          return step.done ? Promise.reject(error) : Promise.resolve(step);
        },
      };
    },
  };
}

/** Like `rejection`, and the error must be an instance of `errorClass`. The result has that type. */
export async function rejectionOf<ErrorType extends Error>(
  promise: Promise<unknown>,
  errorClass: abstract new (...args: never[]) => ErrorType,
): Promise<ErrorType> {
  const error = await rejection(promise);
  if (!(error instanceof errorClass))
    throw new Error(`expected ${errorClass.name}, got ${error.name}: ${error.message}`);

  return error;
}

/** Returns the value, or fails the test when it is undefined or null. It replaces the `!` assertion in tests. */
export function defined<Value>(value: Value | null | undefined): Value {
  if (value === undefined || value === null) throw new Error("expected a value, but it was " + String(value));

  return value;
}

/** The URL that a fake `fetch` gets as its first argument, as text. A fake uses it to log or route a request. */
export function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;

  return input instanceof URL ? input.href : input.url;
}

/** A skill deployer that does nothing. A test that starts a node or a hub passes it, so that no test writes into a home. */
export const noSkill = (): Promise<"unchanged"> => Promise.resolve("unchanged");

/** A login spawner for a test that starts no `gh` login. A call fails the test. */
export const noLoginSpawner = (): never => {
  throw new Error("this test starts no gh login");
};
