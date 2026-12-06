import type { MessageBus, TopicMessage, TopicName } from "../shared/MessageBus";
import type { NodeEvent } from "./NodeStreamState";

/**
 * The topics of the bus of a node. Each `type` of a `NodeEvent` is a topic name, and the rest of the event is the value.
 * The node stream (`GET /api/events`) writes each message with the topic as the SSE event name and the value as the data.
 */
export type NodeTopics = { [Event in NodeEvent as Event["type"]]: Omit<Event, "type"> };

export type NodeTopicName = TopicName<NodeTopics>;

export type NodeBus = MessageBus<NodeTopics>;

/** Where a producer of node events publishes: the bus of a node, or the hub bus for one host (`hostScoped`). */
export interface NodeEventSink {
  publish<Name extends NodeTopicName>(name: Name, value: NodeTopics[Name]): void;
}

/** Publishes one message of a union, such as a checked event of a node: TypeScript cannot match its name to its value. */
export function publishMessage(sink: NodeEventSink, message: TopicMessage<NodeTopics>): void {
  sink.publish(message.name, message.value);
}
