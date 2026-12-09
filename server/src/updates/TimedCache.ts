/** The defaults of a cache of a GitHub answer: five minutes for a good answer, one minute of quiet after a failure. */
export const DEFAULT_TTL_MS = 300_000;
export const DEFAULT_FAIL_BACKOFF_MS = 60_000;

export interface TimedCacheOptions<T> {
  /** Reads the value. A throw is a failure: it is reported to `onError` and starts the failure backoff. */
  load: () => Promise<T>;
  now?: () => number;
  ttlMs?: number;
  failBackoffMs?: number;
  onError?: (message: string) => void;
}

/**
 * Remembers the value of `load` for `ttlMs`. Concurrent calls share one read. A failed read gives the last good value
 * (`undefined` when there is none) and no new read starts for `failBackoffMs`. The cache never throws: a caller that
 * needs the error reads `lastError`.
 */
export class TimedCache<T> {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly failBackoffMs: number;
  private cached: { value: T; at: number } | undefined;
  private failure: { error: unknown; at: number } | undefined;
  private inflight: Promise<T | undefined> | undefined;

  constructor(private readonly options: TimedCacheOptions<T>) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.failBackoffMs = options.failBackoffMs ?? DEFAULT_FAIL_BACKOFF_MS;
  }

  /** The fresh value, or a new read. During the failure backoff it gives the last good value without a read. */
  get(): Promise<T | undefined> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return Promise.resolve(this.cached.value);
    if (this.inflight) return this.inflight;
    if (this.inFailureBackoff()) return Promise.resolve(this.cached?.value);
    return this.refresh();
  }

  /** Reads now, whatever the age of the value. A read in flight is shared. */
  refresh(): Promise<T | undefined> {
    return this.inflight ?? (this.inflight = this.read());
  }

  /** The last good value, with no read. */
  peek(): T | undefined {
    return this.cached?.value;
  }

  /** When the last good value was read. */
  loadedAt(): number | undefined {
    return this.cached?.at;
  }

  /** True while the last read failed less than the failure backoff ago. */
  inFailureBackoff(): boolean {
    return this.isRecent(this.failure?.at);
  }

  /** True when `since` is less than the failure backoff ago. No time is never recent. */
  isRecent(since: number | undefined): boolean {
    return since !== undefined && this.now() - since < this.failBackoffMs;
  }

  /** The error of the last read, when it failed and no read succeeded after it. */
  lastError(): unknown {
    return this.failure?.error;
  }

  private async read(): Promise<T | undefined> {
    try {
      const value = await this.options.load();
      this.cached = { value, at: this.now() };
      this.failure = undefined;
      return value;
    } catch (error) {
      this.failure = { error, at: this.now() };
      this.report(error);
      return this.cached?.value;
    } finally {
      this.inflight = undefined;
    }
  }

  private report(error: unknown): void {
    try {
      this.options.onError?.(error instanceof Error ? error.message : String(error));
    } catch {
      // a broken logger must not change the answer
    }
  }
}
