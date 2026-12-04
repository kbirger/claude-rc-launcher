/*
 * The instance list of one node, with memory, read again while somebody watches. It tells its listeners only about a
 * change: any field, or a memory move that is large enough. The pattern is the one of SessionIndex.
 */
import { PollSource, realTimers } from "../shared/PollSource";
import type { ChangeSource, Timers, Trigger } from "../shared/PollSource";
import { listWithMemory } from "./memorylist";
import type { BackgroundLookup } from "./memorylist";
import type { Instance, Instances } from "./types";

export interface InstancesPayload {
  /** The time at which the scan started. */
  scannedAt: string;
  instances: Instance[];
}
export type InstancesEvent = InstancesPayload & { type: "instances" };

export const INSTANCE_ACTIVE_MS = 5000;
export const INSTANCE_PASSIVE_MS = 300_000;
const MEMORY_STEP_BYTES = 16 * 1024 * 1024;
const MEMORY_STEP_PART = 0.05;
const COMBINE_MS = 500;

/** True when the memory moved by at least 16 MiB and 5 percent, or appeared or went away. */
function memoryMoved(old: number | undefined, next: number | undefined): boolean {
  if (old === undefined || next === undefined) return old !== next;
  const move = Math.abs(next - old);
  return move >= MEMORY_STEP_BYTES && move >= old * MEMORY_STEP_PART;
}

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
  private readonly source: ChangeSource;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly combineMs: number;
  private readonly log: (message: string) => void;
  private readonly listeners = new Set<(event: InstancesEvent) => void>();
  private running: Promise<void> | undefined;
  private dirty = false;
  private last: InstancesEvent | undefined;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private combineTimer: unknown;

  constructor(
    private readonly o: {
      instances: Instances;
      background: BackgroundLookup;
      source?: ChangeSource;
      timers?: Timers;
      now?: () => number;
      combineMs?: number;
      log?: (message: string) => void;
    },
  ) {
    this.timers = o.timers ?? realTimers;
    this.source =
      o.source ??
      new PollSource({
        activeAllMs: INSTANCE_ACTIVE_MS,
        activeLiveMs: INSTANCE_ACTIVE_MS,
        passiveAllMs: INSTANCE_PASSIVE_MS,
        timers: this.timers,
      });
    this.now = o.now ?? Date.now;
    this.combineMs = o.combineMs ?? COMBINE_MS;
    this.log =
      o.log ??
      ((message) => {
        console.error(message);
      });
  }

  start(): void {
    this.source.start((trigger) => {
      this.trigger(trigger);
    });
    this.trigger({ scope: "all" });
  }

  stop(): void {
    this.source.stop();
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

  setActive(active: boolean): void {
    this.source.setActive(active);
  }

  subscribe(fn: (event: InstancesEvent) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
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

    this.last = event;
    this.lastEmitAt = this.now();

    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch (caught) {
        this.log(`instances listener failed: ${caught instanceof Error ? caught.message : String(caught)}`);
      }
    }
  }
}
