import type { Presence } from "../shared/presence";
import { isObject } from "../shared/requests";
import type { SseEvent } from "../shared/ssereader";
import type { StepName } from "../updates";
import { HostError } from "./client";
import { asHostEvent, asInstances, asProcesses, asSessions, isStep, isStr, parse } from "./eventPayloads";
import { hostScoped } from "./hubTopics";
import type { HubBus } from "./hubTopics";
import type { NodeClock } from "./NodeClock";
import type { NodeLogMirror } from "./NodeLogMirror";
import { publishMessage } from "./nodeTopics";
import type { NodeEventSink, NodeSnapshot, NodeTopics } from "./nodeTopics";
import type { PresenceDetail } from "./PresenceBoard";
import type { RestartWindow } from "./RestartWindow";

const MAX_VERSION = 64;

type EventHandler = (data: string, event: string) => void;

/** A parsed snapshot of a node. It comes from another machine, so each field is checked before use. */
type SnapshotFields = { [Field in keyof NodeSnapshot]?: unknown };

export interface StreamEventRouterDeps {
  host: string;
  clock: NodeClock;
  /** The hub bus. The router publishes the events of its host there, through `hostScoped`. */
  bus: HubBus;
  mirror: NodeLogMirror;
  restart: RestartWindow;
  publish(status: Presence["status"], detail?: PresenceDetail): void;
}

function stepEventOf(step: StepName, record: Record<string, unknown>): NodeTopics["step"] {
  return {
    step,
    ...(isStr(record.to) ? { to: record.to } : {}),
    ...(isStr(record.client) ? { client: record.client } : {}),
    ...(isStr(record.detail) ? { detail: record.detail } : {}),
  };
}

/** The start time and the step of the `update` object of a snapshot, as far as the node sends them. */
function updateOf(value: unknown): { startedAt?: string; step?: StepName } {
  const update = isObject(value) ? value : undefined;
  return {
    startedAt: isStr(update?.startedAt) ? update.startedAt : undefined,
    step: isStep(update?.step) ? update.step : undefined,
  };
}

/** Sends each event of a node stream to the part of the hub that wants it. One router serves one connection. */
export class StreamEventRouter {
  /** When the last snapshot of this connection came, in milliseconds. `undefined` before the first one. */
  snapshotAt: number | undefined;

  private readonly byName = new Map<string, EventHandler>([
    [
      "snapshot",
      (data) => {
        this.onSnapshot(data);
      },
    ],
    [
      "instances",
      (data) => {
        this.onInstances(data);
      },
    ],
    [
      "log",
      (data) => {
        this.onLog(data);
      },
    ],
    [
      "sessions",
      (data) => {
        this.onSessions(data);
      },
    ],
    [
      "processes",
      (data) => {
        this.onProcesses(data);
      },
    ],
    [
      "step",
      (data) => {
        this.onStep(data);
      },
    ],
  ]);

  private readonly byPrefix: [string, EventHandler][] = [
    [
      "ssh.",
      (data, event) => {
        this.onHostEvent(data, event);
      },
    ],
    [
      "sudo.",
      (data, event) => {
        this.onHostEvent(data, event);
      },
    ],
    [
      "authentik.",
      (data, event) => {
        this.onHostEvent(data, event);
      },
    ],
  ];

  private readonly sink: NodeEventSink;

  constructor(private readonly deps: StreamEventRouterDeps) {
    this.sink = hostScoped(deps.bus, deps.host);
  }

  handle(event: SseEvent): void {
    const handler =
      this.byName.get(event.event) ?? this.byPrefix.find(([prefix]) => event.event.startsWith(prefix))?.[1];
    handler?.(event.data, event.event);
  }

  private onSnapshot(data: string): void {
    const snapshot: SnapshotFields | undefined = parse(data);
    if (!snapshot) throw new HostError(this.deps.host, "bad response");
    const update = updateOf(snapshot.update);
    this.deps.mirror.onSnapshot(update.startedAt);
    this.snapshotAt = this.deps.clock.nowMs();
    this.deps.restart.noteSnapshot(update.step);
    this.deps.publish("online", isStr(snapshot.version) ? { version: snapshot.version.slice(0, MAX_VERSION) } : {});
    this.reportSessions(snapshot.sessions);
    this.reportSnapshotInstances(snapshot);
    this.reportHostEvent("authentik.check", snapshot.authentikCheck);
  }

  // A node of this version sends the field, with null before its first scan. An older node does not send it.
  private reportSnapshotInstances(snapshot: SnapshotFields): void {
    if ("instances" in snapshot) this.reportInstances(snapshot.instances);
    else this.deps.bus.publish("node.instances", { host: this.deps.host, value: undefined });
  }

  private onInstances(data: string): void {
    this.reportInstances(parse(data));
  }

  private onSessions(data: string): void {
    this.reportSessions(parse(data));
  }

  private onProcesses(data: string): void {
    const tree = asProcesses(parse(data));
    if (tree) this.sink.publish("processes", tree);
  }

  private onLog(data: string): void {
    const record = parse(data);
    if (!record || !isStr(record.line)) return;
    this.deps.mirror.onLine(record.line, record.at);
  }

  private onStep(data: string): void {
    const record = parse(data);
    if (!record || !isStep(record.step)) return;
    const step = stepEventOf(record.step, record);
    this.deps.restart.noteStep(step.step);
    if (step.step === "downloading") this.deps.mirror.onDownloading();
    this.sink.publish("step", step);
  }

  private onHostEvent(data: string, event: string): void {
    this.reportHostEvent(event, parse(data));
  }

  /** An `ssh.`, `sudo.` or `authentik.` event: published only when its name is known and its fields are right. */
  private reportHostEvent(event: string, record: unknown): void {
    const message = isObject(record) ? asHostEvent(event, record) : undefined;
    if (message) publishMessage(this.sink, message);
  }

  private reportSessions(value: unknown): void {
    const list = asSessions(value);
    if (list) this.sink.publish("sessions", list);
  }

  private reportInstances(value: unknown): void {
    const list = asInstances(value);
    if (list) this.sink.publish("instances", list);
  }
}
