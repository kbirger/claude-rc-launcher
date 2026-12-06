import type { WatchFlag } from "../sessions";
import type { Trigger } from "../shared/PollSource";
import type { InstanceIndex } from "./InstanceIndex";

/** The index of the local instances, as a feed uses it. */
export type FeedIndex = Pick<InstanceIndex, "start" | "stop" | "trigger" | "setActive">;

/** The instance list that a node pushes to its hubs: the index, the heartbeat window and the node events. */
export class NodeInstanceFeed {
  private readonly index: FeedIndex;
  private readonly watch: Pick<WatchFlag, "beat" | "stop">;

  /** The index publishes each list on the node bus, which the node stream sends to the hubs. */
  constructor(options: { index: FeedIndex; watch: Pick<WatchFlag, "beat" | "stop"> }) {
    this.index = options.index;
    this.watch = options.watch;
  }

  /** Starts to read the local instances. */
  start(): void {
    this.index.start();
  }

  /** A hub watches: read often for a while. */
  beat(): void {
    this.watch.beat();
  }

  trigger(request: Trigger): void {
    this.index.trigger(request);
  }

  stop(): void {
    this.watch.stop();
    this.index.stop();
  }
}
