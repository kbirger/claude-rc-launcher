/*
 * The instance list of one node, with memory, read again while somebody watches. It tells its listeners only about a
 * change: any field, or a memory move that is large enough. The pattern is the one of SessionIndex.
 */
import { startWith } from "rxjs";
import type { Observable, SchedulerLike, Subscription } from "rxjs";
import type { NodeEventSink } from "../hosts";
import { memoryMoved } from "../shared/memorystep";
import { ALL, INSTANCE_POLL, WATCH_WINDOW_MS, pollTriggers, watched } from "../shared/pollTriggers";
import type { PollIntervals, Trigger } from "../shared/pollTriggers";
import { systemTimers } from "../shared/timers";
import type { Timers } from "../shared/timers";
import { systemScheduler } from "../shared/TimersScheduler";
import { listWithMemory } from "./memorylist";
import type { BackgroundLookup } from "./memorylist";
import type { Instance, Instances } from "./types";

export interface InstancesPayload {
  /** The time at which the scan started. */
  scannedAt: string;
  instances: Instance[];
}
export type InstancesEvent = InstancesPayload & { type: "instances" };

const COMBINE_MS = 500;

function differs(old: Instance[], next: Instance[]): boolean {
  if (old.length !== next.length) return true;
  const byId = new Map(old.map((item) => [item.id, item]));
  return next.some((item) => {
    const was = byId.get(item.id);
    if (!was) return true;
    const { memory: oldMemory, ...oldRest } = was;
    const { memory, ...rest } = item;
    return JSON.stringify(oldRest) !== JSON.stringify(rest) || memoryMoved(oldMemory, memory);
  });
}

export class InstanceIndex {
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly combineMs: number;
  private readonly log: (message: string) => void;
  private running: Promise<void> | undefined;
  private dirty = false;
  private last: InstancesEvent | undefined;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private combineTimer: unknown;
  private polling: Subscription | undefined;

  constructor(
    private readonly o: {
      instances: Instances;
      background: BackgroundLookup;
      /** The heartbeats of a watcher (`instances.watch`). The index polls often until `WATCH_WINDOW_MS` after the last one. */
      beats: Observable<unknown>;
      /** The poll times. Default: INSTANCE_POLL. */
      intervals?: PollIntervals;
      /** The clock of the watch window and of the poll. Default: systemScheduler. */
      scheduler?: SchedulerLike;
      timers?: Timers;
      now?: () => number;
      combineMs?: number;
      log?: (message: string) => void;
      /** Where the index publishes each list: the node bus, or the hub bus as the host `local`. Without it, nowhere. */
      sink?: NodeEventSink;
    },
  ) {
    this.timers = o.timers ?? systemTimers;
    this.now = o.now ?? Date.now;
    this.combineMs = o.combineMs ?? COMBINE_MS;
    this.log =
      o.log ??
      ((message) => {
        console.error(message);
      });
  }

  /** Follows the heartbeats and polls, with a full scan at once. */
  start(): void {
    if (this.polling) return;
    const scheduler = this.o.scheduler ?? systemScheduler;
    const active = watched(this.o.beats, WATCH_WINDOW_MS, scheduler);
    this.polling = pollTriggers(active, this.o.intervals ?? INSTANCE_POLL, scheduler)
      .pipe(startWith(ALL))
      .subscribe((trigger) => {
        this.trigger(trigger);
      });
  }

  /** Stops the poll, the watch window and the combine timer. */
  stop(): void {
    this.polling?.unsubscribe();
    this.polling = undefined;
    if (this.combineTimer !== undefined) this.timers.clearTimeout(this.combineTimer);
    this.combineTimer = undefined;
  }

  /** The `live` scope is for sessions only. A trigger during a scan causes one more scan. */
  trigger(request: Trigger): void {
    if (request.scope === "live") return;

    if (this.running) {
      this.dirty = true;
      return;
    }

    this.running = (async () => {
      try {
        do {
          this.dirty = false;
          await this.scanOnce();
        } while (this.isDirty());
      } finally {
        this.running = undefined;
      }
    })();
  }

  /** Resolves when no scan runs. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** The last emitted event. */
  latest(): InstancesEvent | undefined {
    return this.last;
  }

  // A call hides the narrowing that TypeScript keeps from before an await.
  private isDirty(): boolean {
    return this.dirty;
  }

  private async scanOnce(): Promise<void> {
    const startedAt = this.now();
    let instances: Instance[];

    try {
      instances = await listWithMemory(this.o.instances, this.o.background);
    } catch (caught) {
      this.log(`instance scan failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      return;
    }

    this.publish({ type: "instances", scannedAt: new Date(startedAt).toISOString(), instances });
  }

  private publish(event: InstancesEvent): void {
    // A newer scan replaces a publish that still waits.
    if (this.combineTimer !== undefined) this.timers.clearTimeout(this.combineTimer);
    this.combineTimer = undefined;
    if (this.last && !differs(this.last.instances, event.instances)) return;
    const wait = this.lastEmitAt + this.combineMs - this.now();

    if (wait > 0) {
      this.combineTimer = this.timers.setTimeout(() => {
        this.combineTimer = undefined;
        this.publish(event);
      }, wait);
      return;
    }

    this.emit(event);
  }

  private emit(event: InstancesEvent): void {
    this.last = event;
    this.lastEmitAt = this.now();
    const { type: _type, ...payload } = event;
    this.o.sink?.publish("instances", payload);
  }
}
