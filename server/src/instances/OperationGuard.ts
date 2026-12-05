import { HttpError } from "../shared/HttpError";
import { ChangeLock } from "./ChangeLock";

/**
 * One operation at a time for each instance. `Info` is what a platform remembers about a running operation, such as the
 * user of a start. A settings change also holds a change lock, so that a second change gets its own answer.
 */
export class OperationGuard<Info = undefined> {
  private readonly running = new Map<string, Info | undefined>();
  private readonly changes = new ChangeLock();

  isBusy(id: string): boolean {
    return this.running.has(id);
  }

  info(id: string): Info | undefined {
    return this.running.get(id);
  }

  /** Throws 409 when an operation runs for the id. */
  requireIdle(id: string): void {
    if (this.running.has(id)) throw new HttpError(409, "operation in progress");
  }

  /** Marks the id busy and gives the release. Call it with no await after the idle test. */
  begin(id: string, info?: Info): () => void {
    this.running.set(id, info);

    return () => {
      this.running.delete(id);
    };
  }

  /** Takes the change lock and marks the id busy. The release frees both. Throws 409. */
  beginChange(id: string): () => void {
    const unlock = this.changes.tryLock(id);
    if (!unlock) throw new HttpError(409, "change in progress");

    if (this.running.has(id)) {
      unlock();
      throw new HttpError(409, "operation in progress");
    }

    const release = this.begin(id);

    return () => {
      release();
      unlock();
    };
  }
}
