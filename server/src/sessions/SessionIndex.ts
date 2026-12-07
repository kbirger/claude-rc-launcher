/*
 * The sessions of all instances of this node, kept in memory. The heartbeats of a watching hub set the poll rate
 * (`pollTriggers`), and the poll fires triggers: `all` scans every instance, `instance` rescans one, `live` only reads
 * the live-session files again.
 * After each trigger the index lays the live state over the last scan, compares the result with the last event and
 * emits a full `sessions` event if the list changed. Events are combined: at most one in each combine window.
 * `get()` answers the node route with the last result and does not change the scan rate. See docs/session-files.md.
 */
import { startWith, tap } from "rxjs";
import type { Observable, SchedulerLike, Subscription } from "rxjs";
import type { NodeEventSink } from "../hosts";
import type { Instance, Instances } from "../instances";
import { HttpError } from "../shared/HttpError";
import { memoryMoved } from "../shared/memorystep";
import { ALL, SESSION_POLL, WATCH_WINDOW_MS, pollTriggers, watched } from "../shared/pollTriggers";
import type { PollIntervals, Trigger } from "../shared/pollTriggers";
import { realTimers } from "../shared/timers";
import type { Timers } from "../shared/timers";
import { realScheduler } from "../shared/TimersScheduler";
import { liveOf, mapLimit } from "./InstanceSessions";
import type { LiveInfo } from "./live";
import type { SessionCatalog, SessionSummary } from "./SessionCatalog";
import { sessionHomeOf } from "./SessionMemory";
import type { SessionHome, SessionMemory } from "./SessionMemory";

/** `memory`: the bytes of the process tree of a running session. Set only while somebody watches. */
export type SessionRow = SessionSummary & {
  instance: { id: string; name: string; path: string; state: string };
  memory?: number;
};
export interface SessionsAnswer {
  scannedAt: string;
  sessions: SessionRow[];
}
/** `truncated` is true when the list was over MAX_SESSIONS_BYTES and only the newest rows were kept. It is absent when nothing was cut. */
export interface SessionsPayload {
  scannedAt: string;
  available: boolean;
  sessions: SessionRow[];
  truncated?: boolean;
}
export type SessionsEvent = { type: "sessions" } & SessionsPayload;

/** A `lastActiveAt` move smaller than this from the last event does not count as a change. */
export const ACTIVE_THRESHOLD_MS = 30_000,
  /** At most one event in this time. */
  COMBINE_MS = 500,
  /**
   * The most bytes of one sessions payload as JSON. The SSE reader of the hub stops at 1 MiB for one event, and the
   * node snapshot also holds the version and the update, so this leaves room for them.
   */
  MAX_SESSIONS_BYTES = 900_000;

/** Room for the fields around the rows: `scannedAt`, `available`, `truncated` and the brackets. */
const WRAP_BYTES = 200;
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Keeps the rows under `maxBytes` as JSON. A list that fits comes back as it is. A list that does not fit keeps the
 * newest rows (by `lastActiveAt`) that fit, in their old order, and says `truncated: true`.
 */
export function capSessions(
  rows: SessionRow[],
  maxBytes = MAX_SESSIONS_BYTES,
): { sessions: SessionRow[]; truncated?: true } {
  const budget = maxBytes - WRAP_BYTES;
  if (bytesOf(rows) <= budget) return { sessions: rows };

  const time = (row: SessionRow) => {
    const stamp = Date.parse(row.lastActiveAt);
    return Number.isNaN(stamp) ? Number.NEGATIVE_INFINITY : stamp;
  };

  const order = rows
    .map((row, index) => ({ position: index, stamp: time(row) }))
    .sort((left, right) => right.stamp - left.stamp || left.position - right.position);
  const keep = new Set<number>();
  let used = 2; // the brackets of the array

  for (const { position: index } of order) {
    const size = bytesOf(rows[index]) + (keep.size > 0 ? 1 : 0);
    if (used + size > budget) break;
    used += size;
    keep.add(index);
  }

  return { sessions: rows.filter((_r, index) => keep.has(index)), truncated: true };
}

export interface SessionIndexOptions {
  instances: Instances;
  catalog: SessionCatalog;
  /** The heartbeats of a watcher (`sessions.watch`). The index is active until `WATCH_WINDOW_MS` after the last one. */
  beats: Observable<unknown>;
  /** The poll times. Default: SESSION_POLL. */
  intervals?: PollIntervals;
  /** The clock of the watch window and of the poll. Default: realScheduler. */
  scheduler?: SchedulerLike;
  /** Missing: the rows have no memory. */
  memory?: Pick<SessionMemory, "totals">;
  /** At most this many instances are read at once. */
  concurrency?: number;
  thresholdMs?: number;
  combineMs?: number;
  /** The most bytes of the rows of one event. Default: MAX_SESSIONS_BYTES. */
  maxSessionsBytes?: number;
  timers?: Timers;
  now?: () => number;
  log?: (message: string) => void;
  /** Where the index publishes each list: the node bus, or the hub bus as the host `local`. Without it, nowhere. */
  sink?: NodeEventSink;
}

interface Copy {
  at: number;
  sessions: SessionRow[];
  homes: Map<string, SessionHome>;
}

const keyOf = (row: SessionRow) => `${row.instance.id}\u0000${row.id}`;

function withoutMemory({ memory: _memory, ...rest }: SessionRow): SessionRow {
  return rest;
}

/** A row as text with the keys sorted at every level, without `lastActiveAt` and `memory`. */
function canon(row: SessionRow): string {
  const { lastActiveAt: _ignored, memory: _memory, ...rest } = row;
  return JSON.stringify(rest, (_k, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : value,
  );
}

/** The number limits of the index: what the options set, else the default. */
function limitsOf(options: SessionIndexOptions) {
  return {
    concurrency: options.concurrency ?? 4,
    thresholdMs: options.thresholdMs ?? ACTIVE_THRESHOLD_MS,
    combineMs: options.combineMs ?? COMBINE_MS,
    maxSessionsBytes: options.maxSessionsBytes ?? MAX_SESSIONS_BYTES,
  };
}

export class SessionIndex {
  private readonly concurrency: number;
  private readonly thresholdMs: number;
  private readonly combineMs: number;
  private readonly maxSessionsBytes: number;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private copy: Copy | undefined;
  private running: Promise<void> | undefined;
  private dirty = false;
  private publishing: Promise<void> | undefined;
  private publishAgain = false;
  private last: SessionsEvent | undefined;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private combineTimer: unknown;
  private started = false;
  private polling: Subscription | undefined;
  /** True while somebody watches: only then the memory is read. */
  private active = false;

  constructor(private readonly o: SessionIndexOptions) {
    const limits = limitsOf(o);
    this.concurrency = limits.concurrency;
    this.thresholdMs = limits.thresholdMs;
    this.combineMs = limits.combineMs;
    this.maxSessionsBytes = limits.maxSessionsBytes;
    this.timers = o.timers ?? realTimers;
    this.now = o.now ?? Date.now;
    this.log =
      o.log ??
      ((message) => {
        console.error(message);
      });
  }

  /**
   * Follows the heartbeats and polls, with a full scan at once. With no claudeHome it emits one unavailable event and
   * does not poll. It still follows the heartbeats then, as the watch window did before the poll.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const scheduler = this.o.scheduler ?? realScheduler;
    const active = watched(this.o.beats, WATCH_WINDOW_MS, scheduler).pipe(
      tap((isActive) => {
        this.active = isActive;
      }),
    );

    if (!this.o.instances.claudeHome) {
      this.emit({ type: "sessions", scannedAt: new Date(this.now()).toISOString(), available: false, sessions: [] });
      this.polling = active.subscribe();
      return;
    }

    this.polling = pollTriggers(active, this.o.intervals ?? SESSION_POLL, scheduler)
      .pipe(startWith(ALL))
      .subscribe((trigger) => {
        this.trigger(trigger);
      });
  }

  /** Stops the poll, the watch window and the combine timer. */
  stop(): void {
    this.started = false;
    this.polling?.unsubscribe();
    this.polling = undefined;
    this.active = false;
    this.clearCombine();
  }

  trigger(request: Trigger): void {
    if (!this.o.instances.claudeHome) return;

    if (request.scope === "live") {
      if (this.copy) void this.publish();
      return;
    }

    if (this.running) {
      this.dirty = true;
      return;
    }

    if (request.scope === "instance" && this.copy) void this.run(() => this.scanInstance(request.id));
    else void this.scan();
  }

  /** The last emitted event. */
  latest(): SessionsEvent | undefined {
    return this.last;
  }

  /** The last result, with the running state of each session read again. The first call waits for the first scan. */
  async get(): Promise<SessionsAnswer> {
    if (!this.o.instances.claudeHome) throw new HttpError(501, "sessions are not available on this host");

    let copy = this.current();

    if (!copy) {
      await this.scan();
      copy = this.current();
    }

    if (!copy) throw new HttpError(503, "could not list sessions");
    return { scannedAt: new Date(copy.at).toISOString(), sessions: await this.withLive(copy) };
  }

  // These read a field that changes during an await. A call hides the narrowing that TypeScript keeps from before the await.
  private current(): Copy | undefined {
    return this.copy;
  }

  private isDirty(): boolean {
    return this.dirty;
  }

  private needsAgain(): boolean {
    return this.publishAgain;
  }

  /** Reads all instances now. One scan runs at a time: a call during a scan gets that scan. It never rejects. */
  scan(): Promise<void> {
    return this.run(() => this.scanOnce());
  }

  /** Runs one job with the single flight; a trigger during the job makes a full scan follow it. */
  private run(first: () => Promise<void>): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        this.dirty = false;
        await first();

        while (this.isDirty()) {
          this.dirty = false;
          await this.scanOnce();
        }
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** The rows of the copy with the live-session files read again. The copy is not changed. */
  private async withLive(copy: Copy): Promise<SessionRow[]> {
    const live = new Map<string, ReadonlyMap<string, LiveInfo> | undefined>();
    await Promise.all(
      [...copy.homes].map(async ([id, { home }]) =>
        live.set(id, await this.o.catalog.readLive(home).catch(() => undefined)),
      ),
    );
    return copy.sessions.map((stored): SessionRow => {
      // The copy can still hold the numbers of the time when somebody watched.
      const row = this.active ? stored : withoutMemory(stored);
      const map = live.get(row.instance.id);
      if (!map) return row;
      const { live: _old, ...rest } = row;
      const info = map.get(row.id);
      return info ? { ...rest, live: liveOf(info) } : withoutMemory(rest);
    });
  }

  /** Compares the newest state with the last event and emits it if it differs. One runs at a time; a call during one makes it run again. */
  private publish(): Promise<void> {
    if (this.publishing) {
      this.publishAgain = true;
      return this.publishing;
    }

    this.publishing = (async () => {
      try {
        do {
          this.publishAgain = false;
          await this.publishOnce();
        } while (this.needsAgain());
      } finally {
        this.publishing = undefined;
      }
    })();
    return this.publishing;
  }

  private async publishOnce(): Promise<void> {
    const copy = this.copy;
    if (!copy) return;
    // Cap before the compare: the last event holds the capped rows, so both sides are capped the same way.
    const capped = capSessions(await this.withLive(copy), this.maxSessionsBytes);
    if (this.last && !this.differs(this.last.sessions, capped.sessions) && this.last.truncated === capped.truncated)
      return;
    const wait = this.lastEmitAt + this.combineMs - this.now();

    if (wait > 0) {
      this.armCombineTimer(wait);
      return;
    }

    this.emit({ type: "sessions", scannedAt: new Date(copy.at).toISOString(), available: true, ...capped });
  }

  /** Inside the combine window: one timer publishes the newest state at its end. */
  private armCombineTimer(wait: number): void {
    if (this.combineTimer !== undefined || !this.started) return;
    this.combineTimer = this.timers.setTimeout(() => {
      this.combineTimer = undefined;
      void this.publish();
    }, wait);
  }

  private differs(old: SessionRow[], next: SessionRow[]): boolean {
    if (old.length !== next.length) return true;
    const byKey = new Map(old.map((row) => [keyOf(row), row]));
    if (byKey.size !== next.length) return true;

    for (const row of next) {
      const was = byKey.get(keyOf(row));
      if (!was) return true;
      if (this.rowChanged(was, row)) return true;
    }

    return false;
  }

  private rowChanged(was: SessionRow, row: SessionRow): boolean {
    if (canon(was) !== canon(row) || memoryMoved(was.memory, row.memory)) return true;
    return Math.abs(Date.parse(row.lastActiveAt) - Date.parse(was.lastActiveAt)) >= this.thresholdMs;
  }

  private emit(event: SessionsEvent): void {
    this.last = event;
    this.lastEmitAt = this.now();
    const { type: _type, ...payload } = event;
    this.o.sink?.publish("sessions", payload);
  }

  private clearCombine(): void {
    if (this.combineTimer !== undefined) this.timers.clearTimeout(this.combineTimer);
    this.combineTimer = undefined;
  }

  /** The rows of one instance; an instance that cannot be read gives no rows and no home. */
  private async readInstance(target: Instance): Promise<{ rows: SessionRow[]; home?: SessionHome }> {
    try {
      const claudeHome = await this.o.instances.claudeHome?.(target.id);
      if (!claudeHome) return { rows: [] };
      const rows = await this.o.catalog.instance(claudeHome).list();
      const instance = { id: target.id, name: target.name, path: target.path, state: target.state };
      return { rows: rows.map((summary) => ({ ...summary, instance })), home: sessionHomeOf(claudeHome) };
    } catch {
      return { rows: [] };
    }
  }

  private async scanOnce(): Promise<void> {
    try {
      const instances = await this.o.instances.list();
      const homes = new Map<string, SessionHome>();
      const groups = await mapLimit(instances, this.concurrency, async (target): Promise<SessionRow[]> => {
        const got = await this.readInstance(target);
        if (got.home !== undefined) homes.set(target.id, got.home);
        return got.rows;
      });
      const sessions = await this.withMemory(groups.flat(), homes);
      this.copy = { at: this.now(), sessions, homes };
    } catch (caught) {
      this.log(`session scan failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      return;
    }

    await this.publish();
  }

  /**
   * The rows with the memory of the sessions of `homes`, while somebody watches. With no sample, a running row keeps
   * the number of the copy.
   */
  private async withMemory(rows: SessionRow[], homes: Map<string, SessionHome>): Promise<SessionRow[]> {
    if (!this.active || !this.o.memory) return rows;
    const totals = (await this.o.memory.totals(homes)) ?? this.copiedMemory(rows);
    return rows.map((row) => {
      const memory = totals.get(keyOf(row));
      return memory === undefined ? row : { ...row, memory };
    });
  }

  /** The numbers of the copy for the rows that run, by the key of the row. */
  private copiedMemory(rows: SessionRow[]): Map<string, number> {
    const running = new Set(rows.filter((row) => row.live).map(keyOf));
    const kept = new Map<string, number>();

    for (const row of this.copy?.sessions ?? []) {
      if (row.memory !== undefined && running.has(keyOf(row))) kept.set(keyOf(row), row.memory);
    }

    return kept;
  }

  /** Rescans one instance and replaces its rows. If the instance is gone, scans all. */
  private async scanInstance(id: string): Promise<void> {
    let found: Instance | undefined;

    try {
      found = (await this.o.instances.list()).find((item) => item.id === id);
    } catch (caught) {
      this.log(`session scan failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      return;
    }

    if (!found || !this.copy) {
      await this.scanOnce();
      return;
    }

    const got = await this.readInstance(found);
    const rows = await this.withMemory(got.rows, new Map(got.home === undefined ? [] : [[id, got.home]]));
    const old = this.copy;
    const homes = new Map(old.homes);
    if (got.home !== undefined) homes.set(id, got.home);
    else homes.delete(id);
    this.copy = {
      at: this.now(),
      sessions: [...old.sessions.filter((row) => row.instance.id !== id), ...rows],
      homes,
    };
    await this.publish();
  }
}
