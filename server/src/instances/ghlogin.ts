import { asUser } from "../shared/asuser";
import type { Identity, IdentityFor } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner } from "../shared/runner";
import { LoginAttempt } from "./LoginAttempt";
import type { LoginBook, LoginEntry, LoginInfo } from "./LoginAttempt";

export interface LoginProc {
  onOutput(cb: (chunk: string) => void): void;
  exited: Promise<number>;
  kill(): void;
}
export type LoginSpawner = (
  cmd: string,
  args: string[],
  opts: { env: Record<string, string>; stdin: string },
) => LoginProc;
export interface LoginClock {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
}
export interface LoginStatus {
  state: "pending" | "done" | "failed";
  error?: string;
}

const PIPE_GRACE_MS = 300;

/** The timers of the system. */
export const realLoginClock: LoginClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  },
};

/** Reads a stream to its end and hands each decoded chunk to every callback. A failing callback is ignored. */
function pumpStream(
  stream: ReadableStream<Uint8Array>,
  callbacks: ((chunk: string) => void)[],
  readers: ReadableStreamDefaultReader<Uint8Array>[],
): Promise<void> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  readers.push(reader);

  const deliver = (text: string) => {
    for (const callback of callbacks) {
      try {
        callback(text);
      } catch {}
    }
  };

  return (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        deliver(decoder.decode(value, { stream: true }));
      }
    } catch {}
  })();
}

function cancelReaders(readers: ReadableStreamDefaultReader<Uint8Array>[]): void {
  for (const reader of readers) {
    try {
      reader.cancel().catch(() => {});
    } catch {}
  }
}

/** Waits for both pipes to end, but not longer than a short grace time: a child of the command may hold them open. */
async function waitForPipes(reads: Promise<void>[]): Promise<void> {
  let grace: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(reads),
    new Promise((resolve) => {
      grace = setTimeout(resolve, PIPE_GRACE_MS);
    }),
  ]);
  clearTimeout(grace);
}

/** Kills the process group of the command. When that fails, kills the process alone. */
function killProcessGroup(proc: { pid: number; kill(signal: "SIGKILL"): void }): void {
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {}
  }
}

/** Streams a command with Bun.spawn. stdout and stderr both go to onOutput. kill() ends the whole process group. */
export const bunLoginSpawner: LoginSpawner = (cmd, args, opts) => {
  const proc = Bun.spawn([cmd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: new Blob([opts.stdin]),
    env: opts.env,
    detached: true,
  });
  const callbacks: ((chunk: string) => void)[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const reads = [pumpStream(proc.stdout, callbacks, readers), pumpStream(proc.stderr, callbacks, readers)];

  const exited = (async () => {
    const code = await proc.exited;
    await waitForPipes(reads);
    cancelReaders(readers);
    return code;
  })();
  return {
    onOutput: (callback) => {
      callbacks.push(callback);
    },
    exited,
    kill: () => {
      killProcessGroup(proc);
      cancelReaders(readers);
    },
  };
};

export interface LoginManager {
  start(user?: string): Promise<LoginInfo>;
  status(id: string): Promise<LoginStatus>;
}

interface LoginManagerDeps {
  run: Runner;
  identityFor: IdentityFor;
  spawn?: LoginSpawner;
  clock?: LoginClock;
  /** Tells whether a failed command means the tool is missing (shared with the cloner). */
  missingTool: (cmd: string, stderr: string, tool: string) => string;
}

const LOGIN_ARGS = ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https"];

/** The command that logs `identity` in, as the user of the identity. */
function loginCommand(identity: Identity): { cmd: string; args: string[]; env: Record<string, string> } {
  const user = asUser(identity, "gh", LOGIN_ARGS);
  // gh prints the code and waits for Enter only when prompts are allowed; a no-op BROWSER stops it from opening one.
  const env = { ...user.env, BROWSER: "true" };
  delete (env as Record<string, string | undefined>).GH_PROMPT_DISABLED;
  return { cmd: user.cmd, args: user.args, env };
}

/** The lists of the manager as seen by an attempt: all by id, and the pending ones by key. */
function loginBook(byId: Map<string, LoginEntry>, pendingByKey: Map<string, LoginEntry>): LoginBook {
  return {
    add: (entry) => {
      byId.set(entry.id, entry);
      pendingByKey.set(entry.key, entry);
    },
    release: (entry) => {
      if (pendingByKey.get(entry.key) === entry) pendingByKey.delete(entry.key);
    },
    forget: (id) => {
      byId.delete(id);
    },
  };
}

export function createLoginManager(deps: LoginManagerDeps): LoginManager {
  const spawn = deps.spawn ?? bunLoginSpawner;
  const clock = deps.clock ?? realLoginClock;
  const byId = new Map<string, LoginEntry>();
  const pendingByKey = new Map<string, LoginEntry>();
  const startingByKey = new Map<string, Promise<LoginInfo>>();

  const book = loginBook(byId, pendingByKey);

  const begin = async (key: string, identity: Identity): Promise<LoginInfo> => {
    const command = loginCommand(identity);
    const id = crypto.randomUUID().replaceAll("-", "");
    let proc: LoginProc;

    try {
      proc = spawn(command.cmd, command.args, { env: command.env, stdin: "\n" });
    } catch (error) {
      const stderr = error instanceof Error ? error.message : String(error);
      throw new HttpError(500, `${deps.missingTool(command.cmd, stderr, "gh")} is not installed`);
    }

    const entry: LoginEntry = { id, key, state: "pending" };
    const attempt = new LoginAttempt({
      entry,
      proc,
      identity,
      command: command.cmd,
      book,
      clock,
      run: deps.run,
      missingTool: deps.missingTool,
    });
    return attempt.start();
  };

  return {
    async start(user) {
      const identity = await deps.identityFor(user);
      // One key per OS account: "no user" and the service user's name resolve to the same identity.
      const key = `${identity.uid ?? "service"}|${identity.home}`;
      const existing = pendingByKey.get(key);
      if (existing?.ready) return existing.ready;
      const starting = startingByKey.get(key);
      if (starting) return starting;
      const promise = begin(key, identity).finally(() => {
        startingByKey.delete(key);
      });
      startingByKey.set(key, promise);
      return promise;
    },
    status(id) {
      const response = byId.get(id);
      if (!response) return Promise.reject(new HttpError(404, "unknown login"));
      return Promise.resolve(
        response.error === undefined ? { state: response.state } : { state: response.state, error: response.error },
      );
    },
  };
}
