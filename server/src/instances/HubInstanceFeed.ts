import { createBeatLoop, WatchFlag } from "../sessions";
import type { BeatLoop, HostList } from "../sessions";
import type { Timers, Trigger } from "../shared/PollSource";
import type { Presence } from "../shared/presence";
import { InstanceIndex } from "./InstanceIndex";
import type { InstancesPayload } from "./InstanceIndex";
import { InstancesStore } from "./InstancesStore";
import type { BackgroundLookup } from "./memorylist";
import type { Instances } from "./types";

/**
 * The instance lists that the hub shows: the store of all hosts, the index of the hub's own instances, and the heartbeat
 * that runs while somebody watches.
 */
export class HubInstanceFeed {
  readonly store: InstancesStore;
  /** Each open browser stream is one viewer. */
  readonly viewers: BeatLoop;
  private readonly index: InstanceIndex;

  constructor(options: {
    localName: string;
    registry: HostList;
    presence: { list(): Presence[]; onChange(fn: (item: Presence) => void): () => void };
    instances: Instances;
    background: BackgroundLookup;
    timers?: Timers;
  }) {
    const { localName, registry, presence, instances, background } = options;
    const timers = options.timers ? { timers: options.timers } : {};
    this.store = new InstancesStore({ localName, registry, presence });
    this.index = new InstanceIndex({ instances, background });
    this.index.subscribe((event) => {
      this.store.set("local", event);
    });
    this.index.start();
    this.viewers = createBeatLoop({
      registry,
      presence,
      local: new WatchFlag({ target: this.index, ...timers }),
      path: "/api/instance-watch",
      ...timers,
    });
  }

  /** The list that a node sent. No payload means that the node is too old to send one. */
  set(host: string, payload: InstancesPayload | undefined): void {
    this.store.set(host, payload);
  }

  /** Reads the hub's own instances again. */
  trigger(request: Trigger): void {
    this.index.trigger(request);
  }

  stop(): void {
    this.viewers.stop();
    this.index.stop();
    this.store.stop();
  }
}
