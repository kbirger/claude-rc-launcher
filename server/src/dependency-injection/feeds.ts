import type { HubBus } from "../hosts/hubTopics";
import type { NodeEventSink } from "../hosts/nodeTopics";
import { HubInstanceFeed } from "../instances";
import type { Instances } from "../instances";
import { INSTANCE_ACTIVE_MS, INSTANCE_PASSIVE_MS, InstanceIndex } from "../instances/InstanceIndex";
import { InstancesStore } from "../instances/InstancesStore";
import type { BackgroundLookup } from "../instances/memorylist";
import { NodeInstanceFeed } from "../instances/NodeInstanceFeed";
import type { BeatLoop, HostList } from "../sessions";
import { createBeatLoop } from "../sessions/beat";
import { WatchFlag } from "../sessions/WatchFlag";
import { PollSource } from "../shared/PollSource";
import type { ChangeSource, Timers } from "../shared/PollSource";
import type { Presence } from "../shared/presence";
import { replaced } from "./replace";

/** The poll source of an instance list: the same short time for both active scopes. */
export function instanceChangeSource(timers?: Timers): ChangeSource {
  return new PollSource({
    activeAllMs: INSTANCE_ACTIVE_MS,
    activeLiveMs: INSTANCE_ACTIVE_MS,
    passiveAllMs: INSTANCE_PASSIVE_MS,
    ...(timers ? { timers } : {}),
  });
}

export interface FeedParts {
  instanceSource: ChangeSource;
  instanceIndex: ConstructorParameters<typeof HubInstanceFeed>[0]["index"];
}

export interface IndexDeps {
  instances: Instances;
  background: BackgroundLookup;
}

function indexFor({ instances, background }: IndexDeps, replace: Partial<FeedParts>): FeedParts["instanceIndex"] {
  return replaced(replace, "instanceIndex", () => {
    const source = replaced(replace, "instanceSource", () => instanceChangeSource());

    return new InstanceIndex({ instances, background, source });
  });
}

export interface HubFeedDeps extends IndexDeps {
  localName: string;
  registry: HostList;
  presence: { list(): Presence[] };
  /** Gives the changes of the registry and of the presence. */
  bus: Pick<HubBus, "subscribe">;
  /** Where the list of the hub's own instances goes: the hub bus, as the host `local`. */
  sink: NodeEventSink;
  timers?: Timers;
}

export interface HubFeedParts extends FeedParts {
  feedStore: ConstructorParameters<typeof HubInstanceFeed>[0]["store"];
  feedViewers: BeatLoop;
}

/** The instance feed of a hub. It is not started. */
export function hubInstanceFeed(deps: HubFeedDeps, replace: Partial<HubFeedParts> = {}): HubInstanceFeed {
  const { localName, registry, presence, bus } = deps;
  const timers = deps.timers ? { timers: deps.timers } : {};
  const index = indexFor(deps, replace);
  const store = replaced(replace, "feedStore", () => new InstancesStore({ localName, registry, presence, bus }));
  const viewers = replaced(replace, "feedViewers", () =>
    createBeatLoop({
      registry,
      presence,
      bus,
      local: new WatchFlag({ target: index, ...timers }),
      path: "/api/instance-watch",
      ...timers,
    }),
  );

  // The hub's own list goes on the hub bus with the host `local`, as a node list does.
  index.subscribe(({ type: _type, ...payload }) => {
    deps.sink.publish("instances", payload);
  });

  return new HubInstanceFeed({ store, index, viewers });
}

export interface NodeFeedDeps extends IndexDeps {
  events: NodeEventSink;
  timers?: Timers;
}

/** The instance feed of a node. It is not started. */
export function nodeInstanceFeed(deps: NodeFeedDeps, replace: Partial<FeedParts> = {}): NodeInstanceFeed {
  const index = indexFor(deps, replace);
  const watch = new WatchFlag({ target: index, ...(deps.timers ? { timers: deps.timers } : {}) });

  return new NodeInstanceFeed({ index, watch, events: deps.events });
}
