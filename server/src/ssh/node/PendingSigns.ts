import type { NodeEventSink } from "../../hosts";
import type { HostBinding } from "../hostbinding";

const DEFAULT_SIGN_TIMEOUT_MS = 10_000;

/** The hub did not sign because the grant is over. The agent of an instance can then ask for a new grant. */
export class GrantEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrantEndedError";
  }
}

/** Asks the hub to sign. Resolves with the raw 64-byte Ed25519 signature. */
export type ForwardSign = (keyBlob: Uint8Array, data: Uint8Array, flags: number) => Promise<Uint8Array>;

interface PendingSign {
  grantId: string;
  resolve: (signature: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const base64 = (value: Uint8Array) => Buffer.from(value).toString("base64");

/**
 * The signatures that the agents of a node wait for. An agent asks with an `ssh.sign` event, and the hub answers through
 * `POST /sign-result`. A request that gets no answer fails after `timeoutMs`.
 */
export class PendingSigns {
  private readonly pending = new Map<string, PendingSign>();

  constructor(
    private readonly events: NodeEventSink,
    private readonly timeoutMs = DEFAULT_SIGN_TIMEOUT_MS,
  ) {}

  /** The signer of one grant. The agent of an instance gives the host binding of the connection, and the hub checks it. */
  forwarder(grantId: string, binding?: HostBinding): ForwardSign {
    const proof = binding && {
      hostKey: base64(binding.hostKey),
      sessionId: base64(binding.sessionId),
      signature: base64(binding.signature),
    };

    return (keyBlob, data, flags) =>
      new Promise<Uint8Array>((resolve, reject) => {
        const signId = crypto.randomUUID();
        // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
        const timer = setTimeout(() => {
          this.pending.delete(signId);
          reject(new Error("no signature from the hub"));
        }, this.timeoutMs);
        this.pending.set(signId, { grantId, resolve, reject, timer });
        this.events.publish("ssh.sign", {
          signId,
          grantId,
          keyBlob: base64(keyBlob),
          data: base64(data),
          flags,
          ...(proof ? { binding: proof } : {}),
        });
      });
  }

  /** Whether a sign request with this id waits for an answer. */
  has(signId: string): boolean {
    return this.pending.has(signId);
  }

  /** The hub signed. An unknown id is ignored. */
  resolve(signId: string, signature: Uint8Array): void {
    this.take(signId)?.resolve(signature);
  }

  /** The hub refused to sign. With the code `grant-ended` the error is a `GrantEndedError`. An unknown id is ignored. */
  reject(signId: string, reason: string, code?: "grant-ended"): void {
    this.take(signId)?.reject(code ? new GrantEndedError(reason) : new Error(reason));
  }

  /**
   * Fails the waiting requests of one grant with a `GrantEndedError`. With `undefined`, it fails every request with a
   * plain error, so that no agent asks for a new grant.
   */
  fail(grantId: string | undefined, reason: string): void {
    for (const [signId, pending] of this.pending) {
      if (grantId !== undefined && pending.grantId !== grantId) continue;
      this.take(signId)?.reject(grantId === undefined ? new Error(reason) : new GrantEndedError(reason));
    }
  }

  private take(signId: string): PendingSign | undefined {
    const pending = this.pending.get(signId);
    if (!pending) return undefined;
    this.pending.delete(signId);
    clearTimeout(pending.timer);
    return pending;
  }
}
