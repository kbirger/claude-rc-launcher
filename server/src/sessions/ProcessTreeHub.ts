// The process trees that the hub streams: while somebody listens to a session, its host gets a beat, and the samples of
// the host go to the viewers.
import { EMPTY, Observable, Subject } from "rxjs";
import type { HubBus } from "../hosts";
import { LOCAL_HOST } from "../shared/hostid";
import type { Presence } from "../shared/presence";
import { realTimers } from "../shared/timers";
import type { Timers } from "../shared/timers";
import type { ProcessesPayload, ProcessWatches, TreeState } from "./ProcessWatches";
import type { ProcessNode } from "./treecap";

export interface TreeKey {
  host: string;
  instance: string;
  session: string;
}

export interface TreeUpdate {
  status: "loading" | TreeState | "offline" | "unsupported" | "busy";
  scannedAt?: string;
  processes?: ProcessNode[];
  truncated?: true;
}

/** The parts of the host registry and of the presence that the trees use, so that sessions/ does not import hosts. */
export interface ProcessTreeHubOptions {
  registry: {
    get(id: string):
      | {
          client: {
            call(
              method: "POST",
              path: string,
              options?: { json?: unknown; timeoutMs?: number },
            ): Promise<{ status: number }>;
          };
        }
      | undefined;
  };
  presence: { list(): Presence[] };
  /** Gives the changes of the presence, and the samples of the nodes through `listen`. */
  bus: Pick<HubBus, "subscribe">;
  local: Pick<ProcessWatches, "beat">;
  timers?: Timers;
}

interface Watched {
  key: TreeKey;
  /** The updates of the tree. The tree ends when it has no observer. */
  updates: Subject<TreeUpdate>;
  /** What the viewers got last, with the newest `scannedAt`. A new viewer gets it. */
  latest: TreeUpdate;
  next?: unknown;
  /** True after the node refused a beat with a status other than 404 or 429. A beat that works ends the error. */
  refused?: boolean;
}

const BEAT_MS = 20_000;
const CALL_MS = 3000;
const LOADING: TreeUpdate = { status: "loading" };

const idOf = (host: string, instance: string, session: string) => `${host}\u0000${instance}\u0000${session}`;

const sameButTime = (before: TreeUpdate, now: TreeUpdate) =>
  JSON.stringify({ ...before, scannedAt: undefined }) === JSON.stringify({ ...now, scannedAt: undefined });

/** Keeps the update, and sends it when more than its time changed. */
function publish(entry: Watched, update: TreeUpdate): void {
  const same = sameButTime(entry.latest, update);
  entry.latest = update;
  if (same) return;
  entry.updates.next(update);
}

/**
 * A beat that works ends a state that said it would not. The sample then follows. An error sample of the node stays: only
 * an error of a refused beat ends here.
 */
function recover(entry: Watched): void {
  const { status } = entry.latest;
  const refused = entry.refused === true;
  entry.refused = false;
  if (status === "offline" || status === "unsupported" || status === "busy" || refused) publish(entry, LOADING);
}

export class ProcessTreeHub {
  private readonly options: ProcessTreeHubOptions;
  private readonly timers: Timers;
  private readonly watched = new Map<string, Watched>();
  private readonly offPresence: () => void;
  private stopped = false;

  constructor(options: ProcessTreeHubOptions) {
    this.options = options;
    this.timers = options.timers ?? realTimers;
    this.offPresence = options.bus.subscribe("host.presence", (presence) => {
      this.onPresence(presence);
    });
  }

  /**
   * The updates of the tree of one key: the latest at once, then each change. The end of the last subscription of a
   * key ends its tree.
   */
  watch(key: TreeKey): Observable<TreeUpdate> {
    // After stop() no tree starts: the stream ends at once, so its edge closes and no beat timer is armed.
    if (this.stopped) return EMPTY;
    return new Observable<TreeUpdate>((subscriber) => {
      const id = idOf(key.host, key.instance, key.session);
      const known = this.watched.get(id);
      const entry = known ?? { key, updates: new Subject<TreeUpdate>(), latest: LOADING };
      this.watched.set(id, entry);
      subscriber.next(entry.latest);
      subscriber.add(
        entry.updates.subscribe({
          next: (update) => {
            subscriber.next(update);
          },
          // stop() ends the tree, and so each stream of it.
          complete: () => {
            subscriber.complete();
          },
        }),
      );
      // After the subscription, because a local beat can send its sample during the call.
      if (!known) this.beat(entry);

      return () => {
        this.release(id, entry);
      };
    });
  }

  /** Ends the tree when its last viewer has left. A tree that stop() dropped is left as it is. */
  private release(id: string, entry: Watched): void {
    if (entry.updates.observed || this.watched.get(id) !== entry) return;
    this.timers.clearTimeout(entry.next);
    this.watched.delete(id);
  }

  /** A sample from a host. A session that nobody watches is ignored. */
  set(host: string, payload: ProcessesPayload): void {
    const entry = this.watched.get(idOf(host, payload.instance, payload.session));
    if (!entry) return;
    const { state, scannedAt, processes, truncated } = payload;
    entry.refused = false;
    publish(entry, { status: state, scannedAt, processes, ...(truncated ? { truncated } : {}) });
  }

  /** Takes the process tree samples of each host from `node.processes`. The result ends the subscription. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    return bus.subscribe("node.processes", ({ host, value }) => {
      this.set(host, value);
    });
  }

  /** Ends the beats and the trees. A stream of a tree ends with it, so that its edge closes. */
  stop(): void {
    this.stopped = true;
    this.offPresence();
    const entries = [...this.watched.values()];
    this.watched.clear();

    for (const entry of entries) {
      this.timers.clearTimeout(entry.next);
      entry.updates.complete();
    }
  }

  /** One beat now, and the next one in 20 s. */
  private beat(entry: Watched): void {
    this.timers.clearTimeout(entry.next);
    entry.next = this.timers.setTimeout(() => {
      this.beat(entry);
    }, BEAT_MS);
    if (entry.key.host === LOCAL_HOST) this.beatLocal(entry);
    else void this.beatRemote(entry);
  }

  private beatLocal(entry: Watched): void {
    const { instance, session } = entry.key;
    if (this.options.local.beat(instance, session) === "full") publish(entry, { status: "busy" });
    else recover(entry);
  }

  private async beatRemote(entry: Watched): Promise<void> {
    const { host, instance, session } = entry.key;

    if (!this.online(host)) {
      publish(entry, { status: "offline" });
      return;
    }

    try {
      const answer = await this.options.registry
        .get(host)
        ?.client.call("POST", "/api/process-watch", { json: { instance, session }, timeoutMs: CALL_MS });
      // The answer can land after the last release, or after the host went offline.
      if (answer && this.isWatched(entry) && this.online(host)) this.onAnswer(entry, answer.status);
    } catch {
      // The presence tells whether the host is gone, and the next beat tries again.
    }
  }

  /**
   * What the answer of a node to a beat says about the watch. A 404 is an old node: the beat stops until the presence of
   * the host changes, because each beat would write an audit line there. A 429 is busy. Any other refusal is an error.
   */
  private onAnswer(entry: Watched, status: number): void {
    if (status === 404) {
      this.timers.clearTimeout(entry.next);
      entry.next = undefined;
      publish(entry, { status: "unsupported" });
    } else if (status === 429) {
      publish(entry, { status: "busy" });
    } else if (status >= 300) {
      entry.refused = true;
      publish(entry, { status: "error" });
    } else {
      recover(entry);
    }
  }

  private isWatched(entry: Watched): boolean {
    const { host, instance, session } = entry.key;
    return this.watched.get(idOf(host, instance, session)) === entry;
  }

  private online(host: string): boolean {
    return this.options.presence.list().some((entry) => entry.host === host && entry.status === "online");
  }

  private onPresence({ host, status }: Presence): void {
    if (host === LOCAL_HOST) return;

    for (const entry of this.watched.values()) {
      if (entry.key.host !== host) continue;
      if (status !== "online") publish(entry, { status: "offline" });
      // An unsupported host has no beat: any change of its presence, such as an update, tries again.
      else if (entry.latest.status === "offline" || entry.latest.status === "unsupported") this.beat(entry);
    }
  }
}
