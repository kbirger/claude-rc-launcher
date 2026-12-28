import { join } from "node:path";
import { failureAnswer, identitiesAnswer, signAnswer } from "../agentproto";
import type { AgentRequest } from "../agentproto";
import { AgentServer } from "./AgentServer";
import type { AgentTransport } from "./agenttransport";
import type { Chown } from "./files";
import { UnixAgentTransport } from "./UnixAgentTransport";

// The SSH agent of one grant. It listens on a Unix socket that the session's SSH_AUTH_SOCK points to and speaks the agent
// protocol to the OpenSSH client. It holds no private key: a sign request goes to `forwardSign`, which asks the hub.
// The agent answers a list request with the one public key of the grant. It signs only for that key. Every other request
// gets a failure answer. AgentServer.ts reads the frames and closes a connection that sends a bad one.
// A Windows node gives a `transport` that listens on a named pipe. The agent code is the same for both.

const DEFAULT_SIGN_TIMEOUT_MS = 10_000;

export interface GrantAgentOptions {
  /** The folder for the socket file: the folder of the instance, which its user owns. */
  dir: string;
  /** The top folder of the node. The socket is made in its staging folder and then moved to `dir` (files.ts). */
  topDir: string;
  grantId: string;
  /** The SSH public key blob of the grant's key. */
  publicBlob: Uint8Array;
  comment: string;
  /** Asks the hub to sign. Returns the raw 64-byte Ed25519 signature. */
  forwardSign: (keyBlob: Uint8Array, data: Uint8Array, flags: number) => Promise<Uint8Array>;
  /** When both are given, the socket file belongs to this user and group. */
  uid?: number;
  gid?: number;
  signTimeoutMs?: number;
  /** Changes the owner of the staged socket. For tests. */
  chown?: Chown;
  /** Listens somewhere other than a Unix socket (a named pipe on Windows). `dir`, `topDir`, `uid` and `gid` do not apply. */
  transport?: AgentTransport;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** The Unix socket of the grant, for a node that gives no transport. */
function unixTransport({ dir, topDir, grantId, uid, gid, chown }: GrantAgentOptions): AgentTransport {
  return new UnixAgentTransport({
    path: join(dir, `${grantId}.sock`),
    topDir,
    ...(uid !== undefined && gid !== undefined ? { owner: { uid, gid } } : {}),
    ...(chown ? { chown } : {}),
  });
}

export class GrantAgent {
  private readonly server: AgentServer;
  private readonly signTimeoutMs: number;

  constructor(private readonly options: GrantAgentOptions) {
    this.signTimeoutMs = options.signTimeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS;
    this.server = new AgentServer(options.transport ?? unixTransport(options), () => ({
      answer: (request) => this.answer(request),
      closed: () => {},
    }));
  }

  /**
   * Creates the socket file with mode 600, or the pipe of the transport, and returns its path. A failed start leaves no
   * listener and no file.
   */
  start(): Promise<string> {
    return this.server.start();
  }

  /** Closes every connection and removes the socket file or the pipe. The removal never follows a link. */
  stop(): Promise<void> {
    return this.server.stop();
  }

  /** The answer to one request. A sign that fails rejects, and the server answers with a failure. */
  private async answer(request: AgentRequest): Promise<Uint8Array> {
    if (request.type === "identities")
      return identitiesAnswer([{ blob: this.options.publicBlob, comment: this.options.comment }]);
    if (request.type !== "sign" || !sameBytes(request.keyBlob, this.options.publicBlob)) return failureAnswer();
    return signAnswer(await this.signWithTimeout(request.keyBlob, request.data, request.flags));
  }

  private signWithTimeout(keyBlob: Uint8Array, data: Uint8Array, flags: number): Promise<Uint8Array> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
      timer = setTimeout(() => {
        reject(new Error("sign timed out"));
      }, this.signTimeoutMs);
    });

    // forwardSign may throw before it returns a promise, and may reject after the timeout won: both are handled here.
    const forwarded = Promise.resolve().then(() => this.options.forwardSign(keyBlob, data, flags));
    forwarded.catch(() => {});
    return Promise.race([forwarded, timeout]).finally(() => {
      clearTimeout(timer);
    });
  }
}
