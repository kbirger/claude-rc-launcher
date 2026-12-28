import type { Subscription } from "rxjs";
import type { InstancesEvent, InstancesPayload } from "../instances";
import type { ProcessesEvent, SessionsEvent, SessionsPayload } from "../sessions";
import type { TopicMessage } from "../shared/MessageBus";
import { VERSION } from "../shared/version";
import type { AuthentikCheck, StepName, UpdateHooks } from "../updates";
import type { NodeBus, NodeSnapshot, NodeTopics } from "./nodeTopics";

/** The host binding of the SSH connection that a sign request is for. Each part is the base64 of its bytes. */
export interface SignBinding {
  hostKey: string;
  sessionId: string;
  signature: string;
}

export type NodeEvent =
  | { type: "step"; step: StepName; to?: string; client?: string; detail?: string }
  | { type: "log"; line: string; at: string }
  /** `trigger` is set when an SSH connection started the request. It then has no `minutes` and no `reason`. */
  | {
      type: "ssh.request";
      requestId: string;
      instanceId: string;
      targetId: string;
      minutes?: number;
      reason?: string;
      trigger?: "connect";
    }
  | {
      type: "ssh.sign";
      signId: string;
      grantId: string;
      keyBlob: string;
      data: string;
      flags: number;
      binding?: SignBinding;
    }
  /** The node stopped the control socket of an instance: it opted out, or it was deleted. The hub ends its grants. */
  | { type: "ssh.instance-off"; instanceId: string }
  /** A session asked for sudo. The hub answers with the sign-in link and then the token, through the sudo routes of the node. */
  | { type: "sudo.request"; requestId: string; instanceId: string; nonce: string; reason?: string }
  /** The node turned off sudo requests of an instance: it opted out, or it was deleted. */
  | { type: "sudo.instance-off"; instanceId: string }
  /** The session that asked went away before the answer. The hub ends the entry and closes its push. */
  | { type: "sudo.cancel"; requestId: string }
  /** The later checks of the authentik blueprint ended. The snapshot holds the last one too. */
  | ({ type: "authentik.check" } & AuthentikCheck)
  | SessionsEvent
  | ProcessesEvent
  | InstancesEvent;

interface Line {
  line: string;
  at: string;
}

/**
 * The state of the node stream that a new hub connection needs: the current update step, the last lines of output and the
 * latest session and instance lists, and the last result of the authentik checks. It follows the bus of the node. Its update hooks publish on that bus.
 */
export class NodeStreamState {
  /** The bus of the node. The composition root reads it here, so that a test that gives `NodeStreamState` gives the bus too. */
  readonly bus: NodeBus;
  private readonly now: () => Date;
  private readonly maxLines: number;
  private readonly subscription: Subscription;
  private buffer: Line[] = [];
  private sessions: SessionsPayload | null = null;
  private instances: InstancesPayload | null = null;
  private authentikCheck: AuthentikCheck | undefined;
  private current: { step: StepName; to?: string; startedAt: string } | null = null;

  /** Subscribes to the bus at once: it must come before every other subscriber, so that its state is current first. */
  constructor(bus: NodeBus, options: { now?: () => Date; maxLines?: number } = {}) {
    this.bus = bus;
    this.now = options.now ?? (() => new Date());
    this.maxLines = options.maxLines ?? 200;
    this.subscription = bus.all().subscribe((message) => {
      this.remember(message);
    });
  }

  hooks(): Required<UpdateHooks> {
    return {
      onStep: (event) => {
        this.bus.publish("step", event);
      },
      onLog: (line) => {
        this.bus.publish("log", { line, at: this.now().toISOString() });
      },
      onAuthentikCheck: (result) => {
        this.bus.publish("authentik.check", result);
      },
    };
  }

  /** Stops following the bus. */
  stop(): void {
    this.subscription.unsubscribe();
  }

  /** Keeps the state that a new hub connection needs. The ssh and sudo messages are for the hub only: no state. */
  private remember(message: TopicMessage<NodeTopics>): void {
    switch (message.name) {
      case "sessions":
        this.sessions = message.value;
        return;
      case "instances":
        this.instances = message.value;
        return;
      case "log":
        this.rememberLine(message.value);
        return;
      case "step":
        this.rememberStep(message.value);
        return;
      case "authentik.check":
        this.authentikCheck = message.value;
        return;
      default:
        return;
    }
  }

  private rememberLine(line: Line): void {
    this.buffer.push(line);
    if (this.buffer.length > this.maxLines) this.buffer.splice(0, this.buffer.length - this.maxLines);
  }

  private rememberStep(stepEvent: NodeTopics["step"]): void {
    if (stepEvent.step === "downloading") {
      this.buffer = [];
      // A result from before this update says nothing about it.
      this.authentikCheck = undefined;
      this.current = { step: stepEvent.step, to: stepEvent.to, startedAt: this.now().toISOString() };
    } else if (stepEvent.step === "up-to-date" || stepEvent.step === "failed") {
      this.current = null;
    } else if (this.current) {
      this.current = { ...this.current, step: stepEvent.step, to: stepEvent.to ?? this.current.to };
    }
  }

  /** The first event of a new hub connection, as the state is now. */
  snapshot(): NodeSnapshot {
    return {
      version: VERSION,
      update: this.snapshotUpdate(),
      sessions: this.sessions,
      instances: this.instances,
      ...(this.authentikCheck ? { authentikCheck: this.authentikCheck } : {}),
    };
  }

  snapshotUpdate(): NodeSnapshot["update"] {
    return this.current ? { ...this.current } : null;
  }

  latestSessions(): SessionsPayload | null {
    return this.sessions;
  }

  latestInstances(): InstancesPayload | null {
    return this.instances;
  }

  lines(): { line: string; at: string }[] {
    return this.buffer.map((line) => ({ ...line }));
  }
}
