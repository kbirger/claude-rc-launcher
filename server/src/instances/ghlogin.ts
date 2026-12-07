import type { LoginInfo } from "./LoginAttempt";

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
  // Raw timers: the real clock of the login. Tests give a fake one.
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
      // Raw timer: a one-shot grace for the pipes, cleared when they drain. No poll, so no stop().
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
