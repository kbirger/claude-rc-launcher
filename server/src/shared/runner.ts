export interface RunOptions {
  cwd?: string;
  /** Replaces the whole environment of the child (it is not merged with process.env). */
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}
export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

/** Reads a stream into a buffer that stays readable even if the read never ends. */
function collect(stream: ReadableStream<Uint8Array>) {
  const dec = new TextDecoder();
  const reader = stream.getReader();
  const box = {
    text: "",
    done: Promise.resolve(),
    cancel: () => {
      try {
        reader.cancel().catch(() => {});
      } catch {}
    },
  };
  box.done = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        box.text += dec.decode(value, { stream: true });
      }
    } catch {}
  })();
  return box;
}

const spawnFailure = (error: unknown): RunResult => ({
  code: 127,
  stdout: "",
  stderr: error instanceof Error ? error.message : String(error),
});

/** Kills the process group of `proc` after `timeoutMs`. Without a limit there is no timer. */
function killAfter(proc: Pick<Bun.Subprocess, "pid" | "kill">, timeoutMs: number | undefined) {
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (timeoutMs !== undefined) {
    // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
    timer = setTimeout(() => {
      fired = true;

      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
    }, timeoutMs);
  }

  const disarm = () => {
    clearTimeout(timer);
  };

  return { fired: () => fired, disarm };
}

/** Runs a command via Bun.spawn with an argv array (no shell). Spawn failures yield code 127.
 * On timeout the whole process group is killed, and we stop waiting for pipes that
 * descendants may still hold open. */
export const bunRunner: Runner = async (cmd, args, opts = {}) => {
  let deadline: ReturnType<typeof killAfter> | undefined;

  try {
    const proc = Bun.spawn([cmd, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      cwd: opts.cwd,
      env: opts.env,
      // Only a call with a timeout needs its own process group, so that the timeout can kill the whole group.
      detached: opts.timeoutMs !== undefined,
    });
    deadline = killAfter(proc, opts.timeoutMs);

    const out = collect(proc.stdout);
    const err = collect(proc.stderr);
    const code = await proc.exited;

    if (deadline.fired()) {
      // Give the pipes a short moment to drain, then stop waiting.
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([out.done, err.done]),
        new Promise((resolve) => {
          // Raw timer: a one-shot grace for the pipes, cleared when they drain. No poll, so no stop().
          grace = setTimeout(resolve, 300);
        }),
      ]);
      clearTimeout(grace);
      out.cancel();
      err.cancel();
      return { code: code || 124, stdout: out.text, stderr: err.text, timedOut: true };
    }

    await Promise.all([out.done, err.done]);
    return { code, stdout: out.text, stderr: err.text };
  } catch (error) {
    return spawnFailure(error);
  } finally {
    deadline?.disarm();
  }
};

/** Added after the service's own PATH, so that install, cp, mv, systemctl and systemd-run are always found. */
export const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const commandPath = () => [process.env.PATH, SYSTEM_PATH].filter(Boolean).join(":");

/** The exit code is null when a signal ended the process, although the types say number. */
const exitCodeOf = (code: number | null): number => code ?? 1;

/** Runs a command synchronously with SYSTEM_PATH added to PATH. Spawn failures yield code 127. */
export function run(args: string[], opts?: { timeoutMs?: number }): RunResult {
  try {
    const syncSubprocess = Bun.spawnSync(args, {
      env: { ...process.env, PATH: commandPath() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(opts?.timeoutMs ? { timeout: opts.timeoutMs, killSignal: "SIGKILL" as const } : {}),
    });
    return {
      code: exitCodeOf(syncSubprocess.exitCode),
      stdout: syncSubprocess.stdout.toString(),
      stderr: syncSubprocess.stderr.toString(),
    };
  } catch (error) {
    return spawnFailure(error);
  }
}

/** After a timeout kill, how long the output pipes get to close. A grandchild can hold them open. */
const KILL_GRACE_MS = 500;

/** Like `run`, without blocking the event loop. A timeout kills the command and yields code 124. */
export async function runAsync(args: string[], opts?: { timeoutMs?: number }): Promise<RunResult> {
  const timers: ReturnType<typeof setTimeout>[] = [];

  try {
    const proc = Bun.spawn(args, {
      env: { ...process.env, PATH: commandPath() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([stdout, stderr, code]): RunResult => ({ code, stdout, stderr }),
    );
    done.catch(() => {});
    if (!opts?.timeoutMs) return await done;
    const deadline = new Promise<RunResult>((resolve) => {
      // Raw timers: a one-shot time limit and kill grace of this run, cleared in finally. No poll, so no stop().
      timers.push(
        setTimeout(() => {
          proc.kill("SIGKILL");
          timers.push(
            setTimeout(() => {
              resolve({ code: 124, stdout: "", stderr: `timed out after ${opts.timeoutMs} ms` });
            }, KILL_GRACE_MS),
          );
        }, opts.timeoutMs),
      );
    });
    return await Promise.race([done, deadline]);
  } catch (error) {
    return spawnFailure(error);
  } finally {
    timers.forEach(clearTimeout);
  }
}
