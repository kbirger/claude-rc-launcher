import { randomBytes, timingSafeEqual } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { AgentTransport, ConnectionHandler, RawConnection, AccessResult, TargetSummary } from "../../ssh";

// The control channel of a Windows node. A session runs `claude-rc ssh targets` or `claude-rc ssh request` and the command
// talks to one named pipe of the node. All instances share the pipe, so the identity of the caller is a random token that
// the node puts in the environment of each instance. Every line carries the token. A line with an unknown token closes the
// connection and gets no answer. The instance id comes from the token and never from the line.
//
// The token stops a confused session from using the grant of another instance. It does not stop a hostile session of the
// same Windows user, which can read the environment of a sibling. The design note names this limit.
//
// The protocol is the one of the Linux node (platform/linux/LinuxSshControl.ts): one JSON object for each line, in
// both directions.

/** The longest line that a client may send. */
const MAX_LINE = 16 * 1024;
/** Lines of one connection that wait for an answer. A request can wait long for an approval. */
const MAX_PENDING = 4;
/** A new connection must send a valid line in this time. */
const FIRST_LINE_MS = 5000;
/** The helper's limit of 5632 bytes is 7510 characters in base64url. The helper checks the exact size. */
const MAX_NONCE = 7600;

const SSH_OFF = { ok: false, error: "SSH requests are off for this instance" };
const SUDO_OFF = { ok: false, error: "sudo requests are off for this instance" };

/** Which kinds of request an instance may send. */
export interface ControlAllow {
  ssh: boolean;
  sudo: boolean;
}

export interface WinSshControlOptions {
  transport: AgentTransport;
  targets: () => TargetSummary[];
  request: (input: {
    instanceId: string;
    targetId: string;
    minutes?: number;
    reason?: string;
  }) => Promise<AccessResult>;
  /**
   * A sudo request. `onLink` gets the sign-in link when the hub sends it. `signal` aborts when the client of the pipe
   * goes away before the answer. Without it, every sudo line gets the sudo-off error.
   */
  sudo?: (
    input: { instanceId: string; nonce: string; reason?: string },
    onLink: (url: string) => void,
    signal: AbortSignal,
  ) => Promise<{ token: string }>;
}

interface State {
  decoder: StringDecoder;
  pending: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  buffer: string;
  chain: Promise<void>;
  closed: boolean;
  /** Aborts when the client goes away. A waiting sudo request ends then. */
  abort: AbortController;
}

/** The instance of a token and what it may ask for. */
interface Caller {
  instanceId: string;
  allow: ControlAllow;
}

/** What a handler can do besides its answer: write a line before it, end the connection after it, notice a disconnect. */
interface Reply {
  write: (line: Record<string, unknown>) => void;
  endAfterAnswer: () => void;
  signal: AbortSignal;
}

type Handler = (caller: Caller, message: Record<string, unknown>, reply: Reply) => Promise<Record<string, unknown>>;

const same = (left: string, right: string): boolean => {
  const first = Buffer.from(left);
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
};

const isOptionalNumber = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

/** The fields of a `request` line that the broker takes, or the reason that the line is wrong. */
function requestFields(
  message: Record<string, unknown>,
): { targetId: string; minutes?: number; reason?: string } | string {
  const { targetId, minutes, reason } = message;
  if (typeof targetId !== "string" || targetId === "") return "targetId is required";
  if (!isOptionalNumber(minutes)) return "minutes must be a number";
  if (!isOptionalText(reason)) return "reason must be text";
  return { targetId, ...(minutes === undefined ? {} : { minutes }), ...(reason === undefined ? {} : { reason }) };
}

/** The fields of a `sudo` line that the broker takes, or the reason that the line is wrong. */
function sudoFields(message: Record<string, unknown>): { nonce: string; reason?: string } | string {
  const { nonce, reason } = message;
  if (typeof nonce !== "string" || nonce === "") return "nonce is required";
  if (nonce.length > MAX_NONCE) return "request is too long";
  if (!isOptionalText(reason)) return "reason must be text";
  return { nonce, ...(reason === undefined ? {} : { reason }) };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class WinSshControl {
  private readonly options: WinSshControlOptions;
  private readonly tokens = new Map<string, Caller>();
  private stopListener: (() => Promise<void>) | undefined;
  private pipe = "";

  constructor(options: WinSshControlOptions) {
    this.options = options;
  }

  /** Opens the pipe and returns its name. */
  async start(): Promise<string> {
    if (this.stopListener) throw new Error("the control pipe is already open");
    const listener = await this.options.transport.listen((raw) => this.accept(raw));
    this.stopListener = () => listener.stop();
    this.pipe = listener.path;
    return this.pipe;
  }

  async stop(): Promise<void> {
    const stop = this.stopListener;
    this.stopListener = undefined;
    this.tokens.clear();
    await stop?.();
  }

  /** The name of the pipe. Empty before `start`. */
  get pipeName(): string {
    return this.pipe;
  }

  /** Makes a new token for an instance, with what it may ask for, and forgets an older one of that instance. */
  register(instanceId: string, allow: ControlAllow): string {
    this.unregister(instanceId);
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, { instanceId, allow: { ...allow } });
    return token;
  }

  /** Sets what the token of an instance may ask for from now on. The instance keeps its token. */
  update(instanceId: string, allow: ControlAllow): void {
    for (const caller of this.tokens.values()) if (caller.instanceId === instanceId) caller.allow = { ...allow };
  }

  unregister(instanceId: string): void {
    for (const [token, caller] of this.tokens) if (caller.instanceId === instanceId) this.tokens.delete(token);
  }

  /** The caller of a token, or undefined. The compare takes the same time for any wrong token of the same length. */
  private lookup(token: unknown): Caller | undefined {
    if (typeof token !== "string") return undefined;
    let found: Caller | undefined;
    for (const [known, caller] of this.tokens) if (same(known, token)) found = caller;
    return found;
  }

  private accept(raw: RawConnection): ConnectionHandler {
    const state: State = {
      decoder: new StringDecoder("utf8"),
      pending: 0,
      timer: undefined,
      buffer: "",
      chain: Promise.resolve(),
      closed: false,
      abort: new AbortController(),
    };

    const refuse = () => {
      clearTimeout(state.timer);
      state.closed = true;
      state.buffer = "";
      state.abort.abort();
      raw.end();
    };

    state.timer = setTimeout(refuse, FIRST_LINE_MS);

    return {
      close: () => {
        clearTimeout(state.timer);
        state.closed = true;
        state.abort.abort();
      },
      data: (chunk) => {
        if (state.closed) return;
        state.buffer += state.decoder.write(Buffer.from(chunk));

        for (let end = state.buffer.indexOf("\n"); end !== -1; end = state.buffer.indexOf("\n")) {
          const line = state.buffer.slice(0, end);
          state.buffer = state.buffer.slice(end + 1);

          if (Buffer.byteLength(line) > MAX_LINE) {
            refuse();
            return;
          }

          if (!this.enqueue(raw, state, line)) {
            refuse();
            return;
          }
        }

        if (Buffer.byteLength(state.buffer) > MAX_LINE) refuse();
      },
    };
  }

  /** Returns false when the line has no valid token. The caller then closes the connection. */
  private enqueue(raw: RawConnection, state: State, line: string): boolean {
    let message: Record<string, unknown>;

    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      message = parsed as Record<string, unknown>;
    } catch {
      return false;
    }

    const token = message.token;
    if (this.lookup(token) === undefined) return false;
    if (state.pending >= MAX_PENDING) return false;
    clearTimeout(state.timer);
    state.pending += 1;

    state.chain = state.chain.then(async () => {
      try {
        // A line that waited is checked again: the connection can be closed and the token can be gone by now.
        const caller = state.closed ? undefined : this.lookup(token);
        if (caller === undefined) return;
        await this.answerLine(raw, state, caller, message);
      } finally {
        state.pending -= 1;
      }
    });

    return true;
  }

  /** Answers one line. A handler can write a line before its answer and end the connection after it. */
  private async answerLine(
    raw: RawConnection,
    state: State,
    caller: Caller,
    message: Record<string, unknown>,
  ): Promise<void> {
    const send = (line: Record<string, unknown>) => {
      if (!state.closed) raw.write(Buffer.from(`${JSON.stringify(line)}\n`));
    };

    // An object, so that the check below sees the change that the handler makes.
    const ending = { after: false };
    const reply: Reply = {
      write: send,
      endAfterAnswer: () => {
        ending.after = true;
      },
      signal: state.abort.signal,
    };
    send(await this.answer(caller, message, reply));
    if (!ending.after || state.closed) return;
    // The lines that wait behind this one get no answer: the connection ends.
    state.closed = true;
    raw.end();
  }

  private async answer(
    caller: Caller,
    message: Record<string, unknown>,
    reply: Reply,
  ): Promise<Record<string, unknown>> {
    try {
      const op = String(message.op);
      if (!Object.prototype.hasOwnProperty.call(this.handlers, op)) return { ok: false, error: "unknown op" };

      return await this.handlers[op](caller, message, reply);
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  private readonly handlers: Record<string, Handler> = {
    targets: (caller) => {
      if (!caller.allow.ssh) return Promise.resolve(SSH_OFF);
      return Promise.resolve({ ok: true, targets: this.options.targets() });
    },
    request: async (caller, message) => {
      if (!caller.allow.ssh) return SSH_OFF;
      const fields = requestFields(message);
      if (typeof fields === "string") return { ok: false, error: fields };
      const result = await this.options.request({ instanceId: caller.instanceId, ...fields });
      return { ok: true, ...result };
    },
    sudo: async (caller, message, reply) => {
      const sudo = this.options.sudo;
      if (!caller.allow.sudo || !sudo) return SUDO_OFF;
      const fields = sudoFields(message);
      if (typeof fields === "string") return { ok: false, error: fields };

      // Two lines: the link when the hub sends it, then the token or the error. Then the connection ends.
      reply.endAfterAnswer();

      try {
        // The instance id comes from the token. A field of that name in the message is ignored.
        const { token } = await sudo(
          { instanceId: caller.instanceId, ...fields },
          (link) => {
            reply.write({ ok: true, link });
          },
          reply.signal,
        );
        return { ok: true, token };
      } catch (error) {
        return { ok: false, error: messageOf(error) };
      }
    },
  };
}
