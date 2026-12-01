/** Awaits a promise that must reject and returns the error. A promise that resolves fails the test. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }

  throw new Error("expected the promise to reject, but it resolved");
}

/** An AsyncIterable of the given items. A fake that has to give an async stream uses it. */
export function asyncItems<Item>(items: Iterable<Item>): AsyncIterable<Item> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = items[Symbol.iterator]() as Iterator<Item, undefined>;
      return { next: () => Promise.resolve(iterator.next()) };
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
