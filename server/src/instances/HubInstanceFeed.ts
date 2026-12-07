import type { HubBus } from "../hosts";
import type { NodeHeartbeat } from "../sessions";
import type { Trigger } from "../shared/pollTriggers";
import type { InstancesPayload } from "./InstanceIndex";
import type { InstancesStore } from "./InstancesStore";
import type { FeedIndex } from "./NodeInstanceFeed";

/** The store of the instance lists, as the hub feed and its browser stream use it. */
export type FeedStore = Pick<InstancesStore, "set" | "stop" | "answer">;

/**
 * The instance lists that the hub shows: the store of all hosts, the index of the hub's own instances, and the heartbeat
 * that runs while somebody watches.
 */
export class HubInstanceFeed {
  readonly store: FeedStore;
  /** Each open browser stream goes through `viewers.watched`: one viewer. */
  readonly viewers: Pick<NodeHeartbeat, "watched" | "stop">;
  private readonly index: FeedIndex;

  constructor(options: { store: FeedStore; index: FeedIndex; viewers: Pick<NodeHeartbeat, "watched" | "stop"> }) {
    this.store = options.store;
    this.index = options.index;
    this.viewers = options.viewers;
  }

  /** Starts to read the local instances. The list comes back on the hub bus as `node.instances` of `local`. */
  start(): void {
    this.index.start();
  }

  /** The list that a node sent. No payload means that the node is too old to send one. */
  set(host: string, payload: InstancesPayload | undefined): void {
    this.store.set(host, payload);
  }

  /** Takes the instance list of each host from `node.instances`. The result ends the subscription. */
  listen(bus: Pick<HubBus, "subscribe">): () => void {
    return bus.subscribe("node.instances", ({ host, value }) => {
      this.set(host, value);
    });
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
