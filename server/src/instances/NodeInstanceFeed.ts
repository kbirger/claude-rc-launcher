import type { NodeBus } from "../hosts";
import type { Trigger } from "../shared/pollTriggers";
import type { InstanceIndex } from "./InstanceIndex";

/** The index of the local instances, as a feed uses it. */
export type FeedIndex = Pick<InstanceIndex, "start" | "stop" | "trigger">;

/** The instance list that a node pushes to its hubs: the index and the heartbeat of a watching hub. */
export class NodeInstanceFeed {
  private readonly index: FeedIndex;
  private readonly bus: Pick<NodeBus, "publish">;

  /**
   * The index publishes each list on the node bus, which the node stream sends to the hubs. It reads the heartbeats
   * (`instances.watch`) from the same bus.
   */
  constructor(options: { index: FeedIndex; bus: Pick<NodeBus, "publish"> }) {
    this.index = options.index;
    this.bus = options.bus;
  }

  /** Starts to read the local instances. */
  start(): void {
    this.index.start();
  }

  /** A hub watches: the index reads often for a while. */
  beat(): void {
    this.bus.publish("instances.watch", {});
  }

  trigger(request: Trigger): void {
    this.index.trigger(request);
  }

  stop(): void {
    this.index.stop();
  }
}
