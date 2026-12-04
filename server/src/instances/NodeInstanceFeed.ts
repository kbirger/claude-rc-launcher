import { WatchFlag } from "../sessions";
import type { ChangeSource, Timers, Trigger } from "../shared/PollSource";
import { InstanceIndex } from "./InstanceIndex";
import type { InstancesEvent } from "./InstanceIndex";
import type { BackgroundLookup } from "./memorylist";
import type { Instances } from "./types";

/** The instance list that a node pushes to its hubs: the index, the heartbeat window and the node events. */
export class NodeInstanceFeed {
  private readonly index: InstanceIndex;
  private readonly watch: WatchFlag;

  constructor(options: {
    instances: Instances;
    background: BackgroundLookup;
    events: { emit(event: InstancesEvent): void };
    source?: ChangeSource;
    timers?: Timers;
  }) {
    const { instances, background, source, timers } = options;
    this.index = new InstanceIndex({ instances, background, ...(source ? { source } : {}) });
    this.index.subscribe((event) => {
      options.events.emit(event);
    });
    this.index.start();
    this.watch = new WatchFlag({ target: this.index, ...(timers ? { timers } : {}) });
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
