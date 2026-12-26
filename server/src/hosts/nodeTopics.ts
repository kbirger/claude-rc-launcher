import type { InstancesPayload } from "../instances";
import type { SessionsPayload } from "../sessions";
import type { MessageBus, TopicMessage, TopicName } from "../shared/MessageBus";
import type { AuthentikCheck, StepName } from "../updates";
import type { NodeEvent } from "./NodeStreamState";

/**
 * The local topics of a node: a heartbeat route publishes one, and an index reads it. The node stream never sends them.
 * The hub has the same topics on its own bus, for its own indexes.
 */
export const NODE_LOCAL_TOPICS = ["sessions.watch", "instances.watch"] as const;

/** The value of a heartbeat: it carries nothing. */
export type WatchBeat = Record<string, never>;

export type NodeLocalTopics = Record<(typeof NODE_LOCAL_TOPICS)[number], WatchBeat>;

/**
 * The topics that the node stream (`GET /api/events`) sends. Each `type` of a `NodeEvent` is a topic name, and the rest
 * of the event is the value. The stream writes each message with the topic as the SSE event name and the value as the data.
 */
export type NodeWireTopics = { [Event in NodeEvent as Event["type"]]: Omit<Event, "type"> };

/** The topics of the bus of a node: the wire topics and the local topics. */
export type NodeTopics = NodeWireTopics & NodeLocalTopics;

export type NodeTopicName = TopicName<NodeTopics>;

export type NodeBus = MessageBus<NodeTopics>;

/**
 * The first event of the node stream (`GET /api/events`), named `snapshot`: the state that a new hub connection needs.
 * The kept output lines follow it as `log` events.
 */
export interface NodeSnapshot {
  version: string;
  /** The running update, or null. Its output lines follow the snapshot as `log` events. */
  update: { step: StepName; to?: string; startedAt: string } | null;
  /** Null before the first scan. The same type as the data of the `sessions` event. */
  sessions: SessionsPayload | null;
  /** Null before the first scan. An old node leaves the field out. */
  instances: InstancesPayload | null;
  /** The last result of the later authentik checks, for a hub that was away when it came. Missing when there is none. */
  authentikCheck?: AuthentikCheck;
}

/** The name of a topic that the node stream sends. */
export type NodeWireTopicName = TopicName<NodeWireTopics>;

/** Where a producer of node events publishes: the bus of a node, or the hub bus for one host (`hostScoped`). */
export interface NodeEventSink {
  publish<Name extends NodeWireTopicName>(name: Name, value: NodeWireTopics[Name]): void;
}

/** Publishes one message of a union, such as a checked event of a node: TypeScript cannot match its name to its value. */
export function publishMessage(sink: NodeEventSink, message: TopicMessage<NodeWireTopics>): void {
  sink.publish(message.name, message.value);
}

const LOCAL_NAMES: ReadonlySet<string> = new Set(NODE_LOCAL_TOPICS);

/** True for a message of a topic that the node stream sends, false for a local topic. */
export function isWireMessage(message: TopicMessage<NodeTopics>): message is TopicMessage<NodeWireTopics> {
  return !LOCAL_NAMES.has(message.name);
}
