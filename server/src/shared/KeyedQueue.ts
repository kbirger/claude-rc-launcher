/**
 * Runs the work of one key one after the other. A failure does not stop the next work. Keys do not wait for each other.
 * Use it where two runs for one key would read and rewrite the same file, and one could lose the change of the other.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<Value>(key: string, work: () => Promise<Value>): Promise<Value> {
    const run = (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return run;
  }

  /** Whether work of the key runs or waits. */
  isBusy(key: string): boolean {
    return this.tails.has(key);
  }
}
