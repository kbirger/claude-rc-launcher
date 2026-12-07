import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { asUser } from "../shared/asuser";
import type { Identity } from "../shared/asuser";
import { HostPlatform } from "../shared/HostPlatform";
import { findSessionSocket } from "./live";

/** A socket (not a link, a file or a FIFO) that `ownerUid` owns. */
function isOwnSocket(st: Stats, ownerUid: number): boolean {
  return !st.isSymbolicLink() && st.isSocket() && st.uid === ownerUid;
}

/**
 * Checks that `path` is the user's own unix socket before anything connects to it. It must be a socket (not a link, a
 * file or a FIFO), owned by `ownerUid`, and its real path must be the path itself (no link in any folder of it).
 * Any error gives "refused".
 */
export async function checkSocket(
  path: string,
  ownerUid: number,
  options: { lstat?: typeof lstat; realpath?: typeof realpath } = {},
): Promise<"ok" | "refused"> {
  try {
    const st = await (options.lstat ?? lstat)(path);
    if (!isOwnSocket(st, ownerUid)) return "refused";
    return (await (options.realpath ?? realpath)(path)) === path ? "ok" : "refused";
  } catch {
    return "refused";
  }
}

export type NudgeResult =
  { sent: true } | { sent: false; reason: "not_live" | "socket_refused" | "send_failed" | "unsupported" };

/** The fixed text sent to the session. It never holds the rule. The path is JSON-quoted with line separators escaped, so the text is one line. */
export function nudgeMessage(options: { list: "allow" | "ask" | "deny"; path: string }): string {
  const path = JSON.stringify(options.path)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `The user added a rule to the ${options.list} list in ${path}. You can try the blocked action again. Do not change any settings.`;
}

/** Connects to a unix socket, writes `line` and a newline, and ends. Rejects at the timeout or on any socket error. */
export function sendLine(socket: string, line: string, options: { timeoutMs?: number } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    const connection = connect(socket);

    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.destroy();
      err ? reject(err) : resolve();
    };

    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    const timer = setTimeout(() => {
      finish(new Error("timeout"));
    }, options.timeoutMs ?? 3000);
    connection.on("error", (error) => {
      finish(error);
    });
    connection.on("connect", () =>
      connection.end(line + "\n", () => {
        finish();
      }),
    );
  });
}

const printLine = (entry: string): void => {
  console.log(entry);
};

/** The send child. It is killed at the timeout, and `stop` kills it when it is still there and clears the timer. */
interface SendChild {
  proc: Bun.Subprocess<"pipe", "ignore", "ignore">;
  stop(): void;
}

/** Starts `argv0 nudge-send` as the instance user, with a pipe for its input. */
function startSendChild(identity: Identity, options: { argv0?: string[]; timeoutMs?: number }): SendChild {
  const argv0 = options.argv0 ?? [process.execPath];
  const timeoutMs = options.timeoutMs ?? 3000;
  const user = asUser(identity, argv0[0], [...argv0.slice(1), "nudge-send"]);
  const proc = Bun.spawn([user.cmd, ...user.args], {
    env: user.env,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  let exited = false;
  void proc.exited.then(() => {
    exited = true;
  });
  // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
  const timer = setTimeout(() => {
    proc.kill("SIGKILL");
  }, timeoutMs);

  return {
    proc,
    stop() {
      clearTimeout(timer);
      if (!exited) proc.kill("SIGKILL");
    },
  };
}

/**
 * Writes the input of the child and closes it. True when that failed. A child that ends before it has read its input
 * leaves a broken pipe (EPIPE) on the write. It is not a different failure: the exit code of the child, read next, says
 * why it ended, and the log line has it. The send fails anyway.
 */
async function feed(proc: SendChild["proc"], text: string): Promise<boolean> {
  try {
    await proc.stdin.write(text);
    await proc.stdin.end();
    return false;
  } catch {
    return true;
  }
}

/** The one log line of a failed send. */
function failureLine(code: number | undefined): string {
  return code === undefined ? "nudge child failed" : `nudge child failed exit=${code}`;
}

/**
 * Runs the send child as the instance user. `argv0` is the child command before "nudge-send". The socket path and the line
 * go to the child on stdin (two lines), so the path is not in the command line. Kills it at the timeout. A failure logs one
 * fixed line (no path, no pid, no message) and rejects.
 */
export async function sendAsUser(
  socket: string,
  line: string,
  identity: Identity,
  options: { argv0?: string[]; timeoutMs?: number; log?: (line: string) => void } = {},
): Promise<void> {
  const log = options.log ?? printLine;
  let code: number | undefined;
  let child: SendChild | undefined;

  try {
    child = startSendChild(identity, options);
    const inputLost = await feed(child.proc, socket + "\n" + line + "\n");
    code = await child.proc.exited;
    if (code !== 0 || inputLost) throw new Error("send failed");
  } catch (error) {
    log(failureLine(code));
    throw error;
  } finally {
    child?.stop();
  }
}

interface NudgeOptions {
  home: string;
  sessionId: string;
  message: string;
  identity?: Identity;
  platform?: NodeJS.Platform;
  host?: HostPlatform;
  find?: typeof findSessionSocket;
  send?: Sender;
  /** Tests: replace the root check. */
  isRoot?: () => boolean;
  /** Where the fixed child failure line goes. Defaults to console.log. */
  log?: (line: string) => void;
}

type Sender = (socket: string, line: string, identity?: Identity) => Promise<void>;

function hostOf(options: NudgeOptions): HostPlatform {
  if (options.host) return options.host;
  return options.platform ? HostPlatform.of(options.platform) : HostPlatform.current();
}

/** On a root node a missing uid must never fall back to connecting as root in this process. */
function rootWithoutUid(options: NudgeOptions): boolean {
  return (options.isRoot ?? (() => process.getuid?.() === 0))() && options.identity?.uid === undefined;
}

/** True when the identity names a user other than this process: the send child switches to that user. */
function isOtherUser(identity: Identity | undefined, self: number): boolean {
  return identity?.uid !== undefined && identity.uid !== self;
}

/** A uid of another user without a gid must never fall back to connecting as the server user. */
function lacksGid(identity: Identity | undefined, self: number): boolean {
  return isOtherUser(identity, self) && identity?.gid === undefined;
}

/** The injected sender, or the child of the instance user for another user, or a connection of this process. */
function senderOf(options: NudgeOptions, self: number): Sender {
  if (options.send) return options.send;
  const { identity, log } = options;

  if (identity && isOtherUser(identity, self)) {
    return (entry, value) => sendAsUser(entry, value, identity, log ? { log } : {});
  }

  return (entry, value) => sendLine(entry, value);
}

const selfUid = (): number => process.getuid?.() ?? -1;

type Refusal = Extract<NudgeResult, { sent: false }>["reason"];

/** The reason to refuse before the session is looked up, or undefined. */
function refusalBeforeFind(options: NudgeOptions): Refusal | undefined {
  if (!hostOf(options).procfs) return "unsupported";
  return rootWithoutUid(options) ? "send_failed" : undefined;
}

/** The reason to refuse a socket that was found, or undefined when it may be used. */
async function socketRefusal(socket: string, identity: Identity | undefined): Promise<Refusal | undefined> {
  const self = selfUid();
  if (lacksGid(identity, self)) return "send_failed";
  return (await checkSocket(socket, identity?.uid ?? self)) === "ok" ? undefined : "socket_refused";
}

/** Sends `message` as a user turn to the live session's socket. Never returns or logs the socket path. */
export async function nudge(options: NudgeOptions): Promise<NudgeResult> {
  const early = refusalBeforeFind(options);
  if (early) return { sent: false, reason: early };
  const socket = await (options.find ?? findSessionSocket)({ home: options.home, sessionId: options.sessionId });
  if (!socket) return { sent: false, reason: "not_live" };
  const refusal = await socketRefusal(socket, options.identity);
  if (refusal) return { sent: false, reason: refusal };
  const line = JSON.stringify({ type: "user", message: { role: "user", content: options.message } });

  try {
    await senderOf(options, selfUid())(socket, line, options.identity);
    return { sent: true };
  } catch {
    return { sent: false, reason: "send_failed" };
  }
}

/** Child entry for `nudge-send`: reads two lines from stdin (the socket path, then the line) and sends the line. Prints one fixed word on failure. */
export async function runNudgeSend(
  _argv: string[],
  stdin: () => Promise<string>,
  print: (line: string) => void = console.log,
): Promise<number> {
  try {
    const [socket, line] = (await stdin()).split("\n");
    if (!socket) throw new Error("no socket");
    if (!line) throw new Error("no line");
    await sendLine(socket, line);
    return 0;
  } catch {
    print("failed");
    return 1;
  }
}
