const held = new Set<string>();

/** Run one action per key at a time. A held key gives `busy` at once. */
export async function withSessionLock<T>(key: string, busy: T, run: () => Promise<T>): Promise<T> {
  if (held.has(key)) return busy;
  held.add(key);

  try {
    return await run();
  } finally {
    held.delete(key);
  }
}
