import type { InstancesPayload } from "../instances";
import type { ProcessesPayload, SessionsPayload } from "../sessions";
import type { Presence } from "../shared/presence";
import type { StepName } from "../updates";

export interface StepEvent {
  step: StepName;
  to?: string;
  client?: string;
  detail?: string;
}

/** What the watchers report to the rest of the hub. Every callback is optional except presence and step. */
export interface NodeWatcherCallbacks {
  onPresence(presence: Presence): void;
  onStep(host: string, stepEvent: StepEvent): void;
  onSessions?(host: string, payload: SessionsPayload): void;
  /** A sample of a process tree that the hub watches on a node. */
  onProcesses?(host: string, payload: ProcessesPayload): void;
  /** The instance list of a node. `undefined` means that the node is too old to send one. */
  onInstances?(host: string, payload: InstancesPayload | undefined): void;
  /** Every event of the node whose name starts with `ssh.`, with its parsed data. */
  onSsh?(host: string, event: string, data: Record<string, unknown>): void;
  /** Every event of the node whose name starts with `sudo.`, with its parsed data. */
  onSudo?(host: string, event: string, data: Record<string, unknown>): void;
  /** The host turned `online` (from any other presence, or from none). */
  onOnline?(host: string): void;
  /** The host was `online` and is not any more. */
  onOffline?(host: string): void;
  /** The host was removed from the registry, whatever its presence was. */
  onRemoved?(host: string): void;
}

function safely(call: () => void): void {
  try {
    call();
  } catch {
    // a failing callback must not end a watcher
  }
}

/** Calls the callbacks of the hub. A callback that throws must not end a watcher, so each call swallows its error. */
export class NodeCallbacks {
  constructor(private readonly target: NodeWatcherCallbacks) {}

  presence(entry: Presence): void {
    safely(() => {
      this.target.onPresence(entry);
    });
  }

  online(host: string): void {
    safely(() => {
      this.target.onOnline?.(host);
    });
  }

  offline(host: string): void {
    safely(() => {
      this.target.onOffline?.(host);
    });
  }

  removed(host: string): void {
    safely(() => {
      this.target.onRemoved?.(host);
    });
  }

  step(host: string, stepEvent: StepEvent): void {
    safely(() => {
      this.target.onStep(host, stepEvent);
    });
  }

  sessions(host: string, payload: SessionsPayload): void {
    safely(() => this.target.onSessions?.(host, payload));
  }

  processes(host: string, payload: ProcessesPayload): void {
    safely(() => this.target.onProcesses?.(host, payload));
  }

  instances(host: string, payload: InstancesPayload | undefined): void {
    safely(() => this.target.onInstances?.(host, payload));
  }

  ssh(host: string, event: string, data: Record<string, unknown>): void {
    safely(() => {
      this.target.onSsh?.(host, event, data);
    });
  }

  sudo(host: string, event: string, data: Record<string, unknown>): void {
    safely(() => {
      this.target.onSudo?.(host, event, data);
    });
  }
}
