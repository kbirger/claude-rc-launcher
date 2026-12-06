// The bus of a node in tests: read and write its messages as `NodeEvent` objects, as the tests did before the bus.
import type { NodeEvent } from "../src/hosts/NodeStreamState";
import type { NodeBus, NodeTopics } from "../src/hosts/nodeTopics";
import { MessageBus } from "../src/shared/MessageBus";

export function newNodeBus(): NodeBus {
  return new MessageBus<NodeTopics>();
}

/** Calls `listener` with each message of the bus as a `NodeEvent`: the topic name is the `type`. */
export function onNodeEvent(bus: NodeBus, listener: (event: NodeEvent) => void): () => void {
  const subscription = bus.all().subscribe((message) => {
    listener({ type: message.name, ...message.value } as NodeEvent);
  });

  return () => {
    subscription.unsubscribe();
  };
}

/** Publishes a `NodeEvent`: the `type` is the topic name. */
export function publishNodeEvent(bus: NodeBus, event: NodeEvent): void {
  const { type, ...value } = event;
  (bus as MessageBus<Record<string, unknown>>).publish(type, value);
}
