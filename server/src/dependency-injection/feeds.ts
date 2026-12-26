import type { Observable, SchedulerLike } from "rxjs";
import type { HubBus } from "../hosts/hubTopics";
import type { NodeBus, NodeEventSink } from "../hosts/nodeTopics";
import { HubInstanceFeed } from "../instances";
import type { Instances } from "../instances";
import { InstanceIndex } from "../instances/InstanceIndex";
import { InstancesStore } from "../instances/InstancesStore";
import type { BackgroundLookup } from "../instances/memorylist";
import { NodeInstanceFeed } from "../instances/NodeInstanceFeed";
import type { HostList } from "../sessions";
import { NodeHeartbeat } from "../sessions/NodeHeartbeat";
import type { Presence } from "../shared/presence";
import type { Timers } from "../shared/timers";
import { TimersScheduler } from "../shared/TimersScheduler";
import { replaced } from "./replace";

export interface FeedParts {
  instanceIndex: ConstructorParameters<typeof HubInstanceFeed>[0]["index"];
}

export interface IndexDeps {
  instances: Instances;
  background: BackgroundLookup;
}

interface IndexWiring extends IndexDeps {
  /** Where the index publishes each list. */
  sink: NodeEventSink;
  /** The heartbeats of a watcher: `instances.watch` of the bus. */
  beats: Observable<unknown>;
  scheduler: SchedulerLike | undefined;
}

/** The index of the local instances. It publishes each list on `sink` and polls often after each beat. */
function indexFor(
  { instances, background, sink, beats, scheduler }: IndexWiring,
  replace: Partial<FeedParts>,
): FeedParts["instanceIndex"] {
  return replaced(
    replace,
    "instanceIndex",
    () => new InstanceIndex({ instances, background, sink, beats, ...(scheduler ? { scheduler } : {}) }),
  );
}

export interface HubFeedDeps extends IndexDeps {
  /** Undefined on a hub that runs no sessions. */
  localName: string | undefined;
  registry: HostList;
  presence: { list(): Presence[] };
  /** Gives the changes of the registry and of the presence, and gets the changes of the store. */
  bus: Pick<HubBus, "subscribe" | "publish" | "on">;
  /** Where the list of the hub's own instances goes: the hub bus, as the host `local`. */
  sink: NodeEventSink;
  /** The clock of the poll, of the watch window and of the beat loop. Default: real timers. */
  timers?: Timers;
}

export interface HubFeedParts extends FeedParts {
  feedStore: ConstructorParameters<typeof HubInstanceFeed>[0]["store"];
  feedViewers: HubInstanceFeed["viewers"];
}

/** The instance feed of a hub. It is not started. */
export function hubInstanceFeed(deps: HubFeedDeps, replace: Partial<HubFeedParts> = {}): HubInstanceFeed {
  const { localName, registry, presence, bus } = deps;
  const scheduler = deps.timers ? new TimersScheduler(deps.timers) : undefined;
  // The beat loop beats the hub's own index through the hub bus, as a node route does through the node bus.
  const index = indexFor({ ...deps, beats: bus.on("instances.watch"), scheduler }, replace);
  const store = replaced(replace, "feedStore", () => new InstancesStore({ localName, registry, presence, bus }));
  const viewers = replaced(
    replace,
    "feedViewers",
    () =>
      new NodeHeartbeat({
        registry,
        presence,
        bus,
        local: {
          beat: () => {
            bus.publish("instances.watch", {});
          },
        },
        path: "/api/instance-watch",
        ...(scheduler ? { scheduler } : {}),
      }),
  );

  return new HubInstanceFeed({ store, index, viewers });
}

export interface NodeFeedDeps extends IndexDeps {
  /** The node bus: the index publishes each list on it and reads the heartbeats (`instances.watch`) from it. */
  events: Pick<NodeBus, "publish" | "on">;
  /** The clock of the poll and of the watch window. Default: systemScheduler. */
  scheduler?: SchedulerLike;
}

/** The instance feed of a node. It is not started. */
export function nodeInstanceFeed(deps: NodeFeedDeps, replace: Partial<FeedParts> = {}): NodeInstanceFeed {
  const { events, scheduler } = deps;
  // The node pushes its list to its hubs: the index publishes on the node bus.
  const index = indexFor({ ...deps, sink: events, beats: events.on("instances.watch"), scheduler }, replace);

  return new NodeInstanceFeed({ index, bus: events });
}
