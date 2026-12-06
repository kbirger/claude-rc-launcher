import type { InstancesEvent, InstancesPayload } from "../instances";
import type { ProcessesEvent, SessionsEvent, SessionsPayload } from "../sessions";
import type { StepName, UpdateHooks } from "../updates";

export type NodeEvent =
  | { type: "step"; step: StepName; to?: string; client?: string; detail?: string }
  | { type: "log"; line: string; at: string }
  | { type: "ssh.request"; requestId: string; instanceId: string; targetId: string; minutes?: number; reason?: string }
  | { type: "ssh.sign"; signId: string; grantId: string; keyBlob: string; data: string; flags: number }
  /** The node stopped the control socket of an instance: it opted out, or it was deleted. The hub ends its grants. */
  | { type: "ssh.instance-off"; instanceId: string }
  /** A session asked for sudo. The hub answers with the sign-in link and then the token, through the sudo routes of the node. */
  | { type: "sudo.request"; requestId: string; instanceId: string; nonce: string; reason?: string }
  /** The node turned off sudo requests of an instance: it opted out, or it was deleted. */
  | { type: "sudo.instance-off"; instanceId: string }
  /** The session that asked went away before the answer. The hub ends the entry and closes its push. */
  | { type: "sudo.cancel"; requestId: string }
  | SessionsEvent
  | ProcessesEvent
  | InstancesEvent;

interface Line {
  line: string;
  at: string;
}

// Holds the live state of a node update: the current step and the last lines of output.
export class NodeEvents {
  private readonly now: () => Date;
  private readonly maxLines: number;
  private readonly subs = new Set<(value: NodeEvent) => void>();
  private buffer: Line[] = [];
  private sessions: SessionsPayload | null = null;
  private instances: InstancesPayload | null = null;
  private current: { step: StepName; to?: string; startedAt: string } | null = null;

  constructor(options: { now?: () => Date; maxLines?: number } = {}) {
    this.now = options.now ?? (() => new Date());
    this.maxLines = options.maxLines ?? 200;
  }

  hooks(): Required<UpdateHooks> {
    return {
      onStep: (event) => {
        this.emit({ type: "step", ...event });
      },
      onLog: (line) => {
        this.emit({ type: "log", line, at: this.now().toISOString() });
      },
    };
  }

  emit(nodeEvent: NodeEvent): void {
    this.remember(nodeEvent);

    for (const fn of [...this.subs]) {
      try {
        fn(nodeEvent);
      } catch {
        // one bad subscriber must not stop the others
      }
    }
  }

  /** Keeps the state that a new subscriber needs. The ssh and sudo events are for the hub only: the node keeps no state for them. */
  private remember(nodeEvent: NodeEvent): void {
    switch (nodeEvent.type) {
      case "sessions": {
        const { type: _type, ...payload } = nodeEvent;
        this.sessions = payload;
        return;
      }

      case "instances": {
        const { type: _type, ...payload } = nodeEvent;
        this.instances = payload;
        return;
      }

      case "log":
        this.rememberLine({ line: nodeEvent.line, at: nodeEvent.at });
        return;
      case "step":
        this.rememberStep(nodeEvent);
        return;
      default:
        return;
    }
  }

  private rememberLine(line: Line): void {
    this.buffer.push(line);
    if (this.buffer.length > this.maxLines) this.buffer.splice(0, this.buffer.length - this.maxLines);
  }

  private rememberStep(stepEvent: Extract<NodeEvent, { type: "step" }>): void {
    if (stepEvent.step === "downloading") {
      this.buffer = [];
      this.current = { step: stepEvent.step, to: stepEvent.to, startedAt: this.now().toISOString() };
    } else if (stepEvent.step === "up-to-date" || stepEvent.step === "failed") {
      this.current = null;
    } else if (this.current) {
      this.current = { ...this.current, step: stepEvent.step, to: stepEvent.to ?? this.current.to };
    }
  }

  subscribe(fn: (value: NodeEvent) => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  snapshotUpdate(): { step: StepName; to?: string; startedAt: string } | null {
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
