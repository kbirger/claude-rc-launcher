import { chown as chownDefault } from "node:fs/promises";
import { join } from "node:path";
import { ensureInstanceFolder, listenStaged, MAX_SOCKET_PATH, removeQuietly, stageFits } from "../../ssh";
import type { AccessResult, TargetSummary } from "../../ssh";

// The control socket of one instance. A session on the node runs `claude-rc ssh targets` or `claude-rc ssh request`
// and the command talks to this socket. The socket lives in the folder of the instance (mode 700, owned by the
// instance user), so the identity of the caller is the socket itself: a `request` always carries the instance id that
// this object was built with and a client cannot name another instance.
//
// The protocol is one JSON object for each line, in both directions. A `request` line is answered only when the
// broker settles, which can take as long as the hub needs to get an approval.

/** The longest line that a client may send. */
const MAX_LINE = 16 * 1024;
/** A short token: it is a part of a folder name and of a socket path. */
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface SshControlOptions {
  /** The top folder of the node for SSH files. It is never chowned. */
  dir: string;
  instanceId: string;
  /** The user and group of the instance. When both are given, the folder and the socket belong to them. */
  uid?: number;
  gid?: number;
  /** Which kinds of request this socket serves. The socket exists when one of them is on. */
  allow: { ssh: boolean; sudo: boolean };
  targets: () => TargetSummary[];
  request: (input: {
    instanceId: string;
    targetId: string;
    minutes?: number;
    reason?: string;
  }) => Promise<AccessResult>;
  /**
   * A sudo request. `onLink` gets the sign-in link when the hub sends it. `signal` aborts when the client of the
   * socket goes away before the answer.
   */
  sudo: (
    input: { instanceId: string; nonce: string; reason?: string },
    onLink: (url: string) => void,
    signal: AbortSignal,
  ) => Promise<{ token: string }>;
  /** Changes the owner of a path. For tests. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
}

/** The control socket of one instance, as its owner uses it. */
export interface SshControlLike {
  /** Starts to listen. Returns the socket path. */
  start(): Promise<string>;
  stop(): Promise<void>;
}

/** Makes the control socket of an instance. It listens on the machine, so the wiring gives it. */
export type SshControlFactory = (options: SshControlOptions) => SshControlLike;

/** The folder of the instance and the path of its socket. Refuses an unsafe id and a path that is too long. */
function socketPlace(dir: string, instanceId: string): { folder: string; path: string } {
  if (!TOKEN_RE.test(instanceId)) throw new Error(`unsafe instance id: ${JSON.stringify(instanceId)}`);
  const folder = join(dir, instanceId);
  const path = join(folder, "control.sock");
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH || !stageFits(dir))
    throw new Error(`the socket path is too long (${Buffer.byteLength(path)} bytes, at most ${MAX_SOCKET_PATH})`);
  return { folder, path };
}

interface Connection {
  /** Aborts when the client disconnects. A waiting sudo request ends then. */
  abort: AbortController;
  /** The socket ends when the pending text is written. */
  ending: boolean;
  buffer: string;
  /** Text that the socket did not take yet. */
  pending: string;
  /** Answers go out in the order of the lines, even when a request takes long. */
  chain: Promise<void>;
  closed: boolean;
}

const SSH_OFF = { ok: false, error: "SSH requests are off for this instance" };
const SUDO_OFF = { ok: false, error: "sudo requests are off for this instance" };
/** The helper's limit of 5632 bytes is 7510 characters in base64url. The helper checks the exact size. */
const MAX_NONCE = 7600;
/** How long a stop waits for answers that are about to go out. An SSH request can wait for minutes, so it is short. */
const STOP_DRAIN_MS = 1000;

/** What a handler can do besides its answer: write a line before it, end the connection after it, notice a disconnect. */
interface Reply {
  write: (line: Record<string, unknown>) => void;
  endAfterAnswer: () => void;
  signal: AbortSignal;
}

type Handler = (message: Record<string, unknown>, reply: Reply) => Promise<Record<string, unknown>>;

export class LinuxSshControl {
  private readonly options: SshControlOptions;
  private listener: ReturnType<typeof Bun.listen<Connection>> | undefined;
  private path = "";
  /** The open connections, so that a stop can let their last answers go out. */
  private readonly open = new Set<Bun.Socket<Connection>>();

  constructor(options: SshControlOptions) {
    this.options = options;
  }

  /**
   * Opens the socket and returns its path. The socket is made in the staging folder of the node and moved into the
   * folder of the instance (sshfiles.ts), so a link there is never followed. A failed start leaves no listener and no file.
   */
  async start(): Promise<string> {
    const { dir, instanceId, uid, gid } = this.options;
    const { folder, path } = socketPlace(dir, instanceId);
    if (this.listener) throw new Error("the control socket is already open");

    const owner = uid !== undefined && gid !== undefined ? { uid, gid } : undefined;
    const chown = this.options.chown ?? chownDefault;
    await ensureInstanceFolder(folder, owner, chown);
    this.path = path;

    this.listener = await listenStaged({
      dir,
      path,
      ...(owner ? { owner } : {}),
      chown,
      listen: (staged) =>
        Bun.listen<Connection>({
          unix: staged,
          socket: {
            open: (socket) => {
              socket.data = {
                buffer: "",
                pending: "",
                chain: Promise.resolve(),
                closed: false,
                abort: new AbortController(),
                ending: false,
              };
              this.open.add(socket);
            },
            data: (socket, chunk) => {
              this.onData(socket, chunk);
            },
            drain: (socket) => {
              flush(socket);
            },
            close: (socket) => {
              this.open.delete(socket);
              socket.data.closed = true;
              socket.data.abort.abort();
            },
            error: () => {},
          },
        }),
    });

    return path;
  }

  /**
   * Closes every connection and removes the socket. The removal never follows a link. An answer that settled just
   * before the stop (a sudo request that the node ended) still goes out: the stop first waits up to a second for the
   * answers in progress, then closes.
   */
  async stop(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;

    if (listener) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_DRAIN_MS);
      });
      const chains = [...this.open].map((socket) => socket.data.chain);
      await Promise.race([Promise.allSettled(chains), late]);
      clearTimeout(timer);
      listener.stop(true);
      this.open.clear();
    }

    if (this.path) await removeQuietly(this.path);
  }

  private onData(socket: Bun.Socket<Connection>, chunk: Uint8Array): void {
    const connection = socket.data;
    connection.buffer += Buffer.from(chunk).toString("utf8");

    for (let end = connection.buffer.indexOf("\n"); end !== -1; end = connection.buffer.indexOf("\n")) {
      const line = connection.buffer.slice(0, end);
      connection.buffer = connection.buffer.slice(end + 1);

      if (Buffer.byteLength(line) > MAX_LINE) {
        tooLong(socket);
        return;
      }

      this.enqueue(socket, line);
    }

    if (Buffer.byteLength(connection.buffer) > MAX_LINE) tooLong(socket);
  }

  private enqueue(socket: Bun.Socket<Connection>, line: string): void {
    const connection = socket.data;
    connection.chain = connection.chain.then(async () => {
      if (connection.closed || connection.ending) return;
      let endAfter = false;
      const reply: Reply = {
        write: (item) => {
          if (!connection.closed) send(socket, item);
        },
        endAfterAnswer: () => {
          endAfter = true;
        },
        signal: connection.abort.signal,
      };
      const answer = await this.answer(line, reply);
      if (isClosed(connection)) return;
      // Set before the send: the end comes when the last text is written, never after an earlier line.
      connection.ending = endAfter;
      send(socket, answer);
    });
  }

  private async answer(line: string, reply: Reply): Promise<Record<string, unknown>> {
    const message = parseLine(line);
    if (typeof message === "string") return { ok: false, error: message };

    try {
      const op = String(message.op);
      if (!Object.prototype.hasOwnProperty.call(this.handlers, op)) return { ok: false, error: "unknown op" };

      return await this.handlers[op](message, reply);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private readonly handlers: Record<string, Handler> = {
    targets: () => {
      if (!this.options.allow.ssh) return Promise.resolve(SSH_OFF);
      return Promise.resolve({ ok: true, targets: this.options.targets() });
    },
    request: async (message) => {
      if (!this.options.allow.ssh) return SSH_OFF;
      const fields = requestFields(message);
      if (typeof fields === "string") return { ok: false, error: fields };

      // The instance id is the one of this socket. A field of that name in the message is ignored.
      const result = await this.options.request({ instanceId: this.options.instanceId, ...fields });
      return { ok: true, ...result };
    },
    sudo: async (message, reply) => {
      if (!this.options.allow.sudo) return SUDO_OFF;
      const fields = sudoFields(message);
      if (typeof fields === "string") return { ok: false, error: fields };

      // Two lines: the link when the hub sends it, then the token or the error. Then the connection ends.
      reply.endAfterAnswer();

      try {
        // The instance id is the one of this socket. A field of that name in the message is ignored.
        const { token } = await this.options.sudo(
          { instanceId: this.options.instanceId, ...fields },
          (link) => {
            reply.write({ ok: true, link });
          },
          reply.signal,
        );
        return { ok: true, token };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

const isOptionalNumber = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === "number" && Number.isFinite(value));

const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

/** The fields of an `request` line that the broker takes, or the reason that the line is wrong. */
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

/** The JSON object of a line, or the reason that the line is wrong. */
function parseLine(line: string): Record<string, unknown> | string {
  if (line.trim() === "") return "empty line";
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return "not valid JSON";
  }

  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : "a line must be a JSON object";
}

/** The client may disconnect while a handler waits. A function, so that the check is not narrowed by an earlier one. */
function isClosed(connection: Connection): boolean {
  return connection.closed;
}

function tooLong(socket: Bun.Socket<Connection>): void {
  socket.data.buffer = "";
  socket.data.closed = true;
  socket.write(`${JSON.stringify({ ok: false, error: "line is longer than 16 KiB" })}\n`);
  socket.end();
}

function send(socket: Bun.Socket<Connection>, answer: Record<string, unknown>): void {
  socket.data.pending += `${JSON.stringify(answer)}\n`;
  flush(socket);
}

function flush(socket: Bun.Socket<Connection>): void {
  const connection = socket.data;
  if (connection.pending === "") return;
  const written = socket.write(connection.pending);
  connection.pending =
    written >= Buffer.byteLength(connection.pending)
      ? ""
      : Buffer.from(connection.pending).subarray(written).toString("utf8");
  if (connection.pending === "" && connection.ending && !connection.closed) socket.end();
}
