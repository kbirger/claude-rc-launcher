// The process watches of a node: while a hub beats for a session, its process tree is read and sent as events.
import type { Instances } from "../instances";
import { HttpError } from "../shared/HttpError";
import { realTimers } from "../shared/PollSource";
import type { Timers } from "../shared/PollSource";
import type { ProcessReader, ProcessRow } from "./processes";
import { sessionHomeOf } from "./SessionMemory";
import type { SessionMemory } from "./SessionMemory";
import { treeNodes } from "./treecap";
import type { ProcessNode } from "./treecap";

export type TreeState = "ok" | "ended" | "error";

export interface ProcessesPayload {
  instance: string;
  session: string;
  scannedAt: string;
  state: TreeState;
  processes: ProcessNode[];
  truncated?: true;
}

export type ProcessesEvent = ProcessesPayload & { type: "processes" };

const SAMPLE_MS = 5000;
const EXPIRY_MS = 60_000;
const LIMIT_MS = 3000;
const MAX_WATCHES = 8;
const STEP_BYTES = 1024 * 1024;

type Tree = Pick<ProcessesPayload, "state" | "processes" | "truncated">;

const ENDED: Tree = { state: "ended", processes: [] };
const FAILED: Tree = { state: "error", processes: [] };

interface Watch {
  key: string;
  instance: string;
  session: string;
  /** False after the end of the watch: a read that lands later does nothing. */
  alive: boolean;
  /** The newest sample, which a beat sends again. */
  latest?: ProcessesPayload;
  /** The last sample that was sent. A new sample is compared with it, so that small moves add up. */
  sent?: ProcessesPayload;
  expiry?: unknown;
  next?: unknown;
  limit?: unknown;
}

function moved(before: ProcessNode | undefined, now: ProcessNode): boolean {
  if (!before) return true;
  if (before.name !== now.name || before.target !== now.target) return true;

  return Math.abs(before.bytes - now.bytes) >= STEP_BYTES || Math.abs(before.total - now.total) >= STEP_BYTES;
}

function changed(before: ProcessesPayload | undefined, now: ProcessesPayload): boolean {
  if (!before) return true;
  if (before.state !== now.state || before.truncated !== now.truncated) return true;
  if (before.processes.length !== now.processes.length) return true;
  const byPid = new Map(before.processes.map((node) => [node.pid, node]));

  return now.processes.some((node) => moved(byPid.get(node.pid), node));
}

export interface ProcessWatchesOptions {
  instances: Instances;
  memory: SessionMemory;
  reader: ProcessReader;
  emit(event: ProcessesEvent): void;
  timers?: Timers;
  now?: () => number;
}

export class ProcessWatches {
  private readonly options: ProcessWatchesOptions;
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly watches = new Map<string, Watch>();
  /** The read that runs for a session. It stays when its watch ends, so that a new watch waits for it. */
  private readonly pending = new Map<string, Promise<unknown>>();
  private stopped = false;

  constructor(options: ProcessWatchesOptions) {
    this.options = options;
    this.timers = options.timers ?? realTimers;
    this.now = options.now ?? Date.now;
  }

  /** Starts or extends the watch of a session. A new watch above the limit is "full". */
  beat(instance: string, session: string): "ok" | "full" {
    // A beat can still arrive while the process shuts down. It must not start a read or a timer.
    if (this.stopped) return "ok";
    const key = `${instance}\u0000${session}`;
    const known = this.watches.get(key);

    if (known) {
      this.extend(key, known);
      if (known.latest) this.send(known, known.latest);

      return "ok";
    }

    if (this.watches.size >= MAX_WATCHES) return "full";
    const watch: Watch = { key, instance, session, alive: true };
    this.watches.set(key, watch);
    this.extend(key, watch);
    this.sample(watch);

    return "ok";
  }

  stop(): void {
    this.stopped = true;
    for (const [key, watch] of this.watches) this.end(key, watch);
  }

  private extend(key: string, watch: Watch): void {
    this.timers.clearTimeout(watch.expiry);
    watch.expiry = this.timers.setTimeout(() => {
      this.end(key, watch);
    }, EXPIRY_MS);
  }

  private end(key: string, watch: Watch): void {
    watch.alive = false;
    for (const handle of [watch.expiry, watch.next, watch.limit]) this.timers.clearTimeout(handle);
    this.watches.delete(key);
  }

  /**
   * One read, then the next one 5 s after it ends, so that a watch never has two reads at a time. A read over the time
   * limit is an error, and its late result is dropped.
   */
  private sample(watch: Watch): void {
    let late = false;
    watch.limit = this.timers.setTimeout(() => {
      late = true;
      this.record(watch, FAILED);
    }, LIMIT_MS);

    void this.queued(watch).then((tree) => {
      if (!watch.alive) return;
      this.timers.clearTimeout(watch.limit);
      if (!late) this.record(watch, tree);
      watch.next = this.timers.setTimeout(() => {
        this.sample(watch);
      }, SAMPLE_MS);
    });
  }

  /** The read of the watch, after the read that still runs for its session, if any. It never rejects. */
  private queued(watch: Watch): Promise<Tree> {
    const { key } = watch;
    const start = () => (watch.alive ? this.read(watch) : Promise.resolve(ENDED));
    const earlier = this.pending.get(key);
    const tree = (earlier ? earlier.then(start) : start()).catch(() => FAILED);
    this.pending.set(key, tree);
    void tree.then(() => {
      if (this.pending.get(key) === tree) this.pending.delete(key);
    });

    return tree;
  }

  /**
   * No live file is ended. A live file whose root the reader gives no rows for is an error: the pid failed the user or
   * start time check, or it is gone while its live file stays.
   */
  private async read({ instance, session }: Watch): Promise<Tree> {
    const target = await this.targetOf(instance);
    if (!target) return ENDED;
    const root = (await this.options.memory.roots(sessionHomeOf(target))).get(session);
    if (!root) return ENDED;
    const rows: ProcessRow[] | undefined = (await this.options.reader.read([root], { targets: true })).get(root);

    return rows ? { state: "ok", ...treeNodes(rows) } : FAILED;
  }

  /** Undefined when there is no such instance. */
  private async targetOf(instance: string) {
    try {
      return await this.options.instances.claudeHome?.(instance);
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  private record(watch: Watch, tree: Tree): void {
    const { instance, session } = watch;
    watch.latest = { instance, session, scannedAt: new Date(this.now()).toISOString(), ...tree };
    if (changed(watch.sent, watch.latest)) this.send(watch, watch.latest);
  }

  private send(watch: Watch, payload: ProcessesPayload): void {
    watch.sent = payload;
    this.options.emit({ type: "processes", ...payload });
  }
}
