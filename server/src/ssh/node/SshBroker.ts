import type { NodeEventSink } from "../../hosts";

const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;

export interface TargetSummary {
  id: string;
  account: string;
  address: string;
  /**
   * What a login without a request needs: the port, the public key blob of the target and its pinned host key as a
   * `<type> <base64>` line. Missing when the hub does not take requests from a connection.
   */
  connect?: { port: number; publicBlob: Uint8Array; hostKey: string };
}

export interface AccessResult {
  socket: string;
  config: string;
  endsAt: number;
  /** The full path of the checked `ssh` program. Set on a Windows node only. */
  ssh?: string;
}

/** The instance that asks, and the target that it asks for. */
export interface AccessPair {
  instanceId: string;
  targetId: string;
}

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/** One request to the hub, and everything that waits for its answer. */
interface WaitingRequest extends AccessPair {
  /** The call of the node CLI that made the request. Missing when an SSH connection made it. */
  access?: Waiter<AccessResult>;
  /** The logins that wait for the same access. */
  logins: Waiter<void>[];
  /** False after a reset: the hub may have forgotten the request, so a new login must not wait for it. */
  joinable: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export interface SshBrokerOptions {
  events: NodeEventSink;
  requestTimeoutMs?: number;
  /** Gets each new list of targets. */
  onTargets?: (targets: TargetSummary[]) => void;
}

function rejectAll({ access, logins }: Pick<WaitingRequest, "access" | "logins">, reason: string): void {
  for (const waiter of [...(access ? [access] : []), ...logins]) waiter.reject(new Error(reason));
}

/**
 * The requests for access to a target, from the node CLI and from the SSH connections of the instances. Each one waits
 * for the answer of the hub.
 */
export class SshBroker {
  private readonly waiting = new Map<string, WaitingRequest>();
  private list: TargetSummary[] = [];
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: SshBrokerOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** Asks the hub for access and waits. Fails with the reason of the hub, or after `requestTimeoutMs`. */
  request(input: AccessPair & { minutes?: number; reason?: string }): Promise<AccessResult> {
    const { instanceId, targetId } = input;

    return new Promise<AccessResult>((resolve, reject) => {
      const requestId = this.wait({ instanceId, targetId, access: { resolve, reject }, logins: [] });
      this.options.events.publish("ssh.request", { requestId, ...input });
    });
  }

  /**
   * Waits until the instance has access to the target. When a request for this pair waits already, also one of the node
   * CLI, the login waits with it, so that the owner gets one prompt. Else it asks the hub. Fails as `request` does.
   */
  connect({ instanceId, targetId }: AccessPair): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const login = { resolve, reject };
      const known = [...this.waiting.values()].find(
        (entry) => entry.joinable && entry.instanceId === instanceId && entry.targetId === targetId,
      );

      if (known) {
        known.logins.push(login);
        return;
      }

      const requestId = this.wait({ instanceId, targetId, logins: [login] });
      this.options.events.publish("ssh.request", { requestId, instanceId, targetId, trigger: "connect" });
    });
  }

  /** Whether a request with this id still waits for the answer of the hub. */
  isWaiting(requestId: string): boolean {
    return this.waiting.has(requestId);
  }

  /**
   * The hub approved a request of the node CLI. Returns false when no such request waits: nobody gets the answer. The
   * logins that wait with it go on, so the grant must be in the `GrantTable` before this call.
   */
  activate(requestId: string, result: AccessResult): boolean {
    const access = this.waiting.get(requestId)?.access;
    if (!access) return false;
    access.resolve(result);
    this.letLoginsIn(requestId);
    return true;
  }

  /**
   * The hub approved the request of a connection. Returns false when no such request waits. The logins go on, so the
   * grant must be in the `GrantTable` before this call.
   */
  activateConnect(requestId: string): boolean {
    const request = this.waiting.get(requestId);
    if (!request || request.access) return false;
    this.letLoginsIn(requestId);
    return true;
  }

  /** The hub refused. An unknown or finished request id is ignored. */
  reject(requestId: string, reason: string): void {
    const request = this.take(requestId);
    if (request) rejectAll(request, reason);
  }

  /**
   * Fails every login that waits. A request of the node CLI keeps waiting, because the hub can still have it. No later
   * login joins it: after a restart, the hub does not know it, and the login would wait for a prompt that never comes.
   */
  failConnects(reason: string): void {
    for (const [requestId, request] of this.waiting) {
      const logins = request.logins.splice(0);
      request.joinable = false;
      if (!request.access) this.take(requestId);
      rejectAll({ logins }, reason);
    }
  }

  setTargets(list: TargetSummary[]): void {
    this.list = list.map((target) => ({ ...target }));
    this.options.onTargets?.(this.targets());
  }

  targets(): TargetSummary[] {
    return this.list.map((target) => ({ ...target }));
  }

  /** Keeps a request until its answer or its time limit. Returns its new id. */
  private wait(request: Omit<WaitingRequest, "timer" | "joinable">): string {
    const requestId = crypto.randomUUID();
    // Raw timer: a one-shot time limit of this request, cleared when the request ends. No poll, so no stop().
    const timer = setTimeout(() => {
      this.reject(requestId, "no answer from the hub");
    }, this.requestTimeoutMs);
    this.waiting.set(requestId, { ...request, joinable: true, timer });
    return requestId;
  }

  private letLoginsIn(requestId: string): void {
    for (const login of this.take(requestId)?.logins ?? []) login.resolve();
  }

  private take(requestId: string): WaitingRequest | undefined {
    const request = this.waiting.get(requestId);
    if (!request) return undefined;
    this.waiting.delete(requestId);
    clearTimeout(request.timer);
    return request;
  }
}
