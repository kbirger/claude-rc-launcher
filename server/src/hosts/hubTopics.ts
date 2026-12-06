import type { InstanceStoreChange, InstancesPayload } from "../instances";
import type { StoreChange } from "../sessions";
import type { MessageBus } from "../shared/MessageBus";
import type { Presence } from "../shared/presence";
import type { UpdateEntry } from "../updates";
import type { HostChange } from "./HostRegistry";
import type { NodeEventSink, NodeTopicName, NodeTopics } from "./nodeTopics";

/** A value that one host sent, or that the hub's own local part made. */
export interface HostValue<Value> {
  host: string;
  value: Value;
}

/**
 * The node topics on the hub bus: `node.` and the node topic name, with the host. `node.instances` can be `undefined`:
 * the node is too old to send an instance list.
 */
export type HubNodeTopics = {
  [Name in Exclude<NodeTopicName, "instances"> as `node.${Name}`]: HostValue<NodeTopics[Name]>;
} & { "node.instances": HostValue<InstancesPayload | undefined> };

/** The topics of the hub itself. */
export interface HubOwnTopics {
  "host.presence": Presence;
  "host.online": { host: string };
  "host.offline": { host: string };
  "host.removed": { host: string };
  "hosts.changed": HostChange;
  "update.entry": UpdateEntry;
  "update.log": { host: string; line: string; at: string };
  "sessions.change": StoreChange;
  "instances.change": InstanceStoreChange;
}

export type HubTopics = HubNodeTopics & HubOwnTopics;

export type HubBus = MessageBus<HubTopics>;

/**
 * A sink that publishes the events of one host on the hub bus. The router of each node stream and the hub's own local
 * producers use it, so that a consumer cannot tell a local event from a remote one.
 */
export function hostScoped(bus: HubBus, host: string): NodeEventSink {
  return {
    publish(name, value) {
      // The key is `node.${name}` and the value is the matching HostValue: TypeScript cannot follow the template key.
      (bus as MessageBus<Record<string, HostValue<unknown>>>).publish(`node.${name}`, { host, value });
    },
  };
}
