import { existsSync } from "node:fs";
import { readFile, readlink, realpath, stat } from "node:fs/promises";
import { statStartTime } from "../../sessions";
import type { ClaudeRun, LiveProcess, StopResult } from "../../sessions";
import { asUser } from "../../shared/asuser";
import type { Identity } from "../../shared/asuser";
import { PathRules } from "../../shared/PathRules";
import { within } from "../../shared/paths";
import { bunRunner } from "../../shared/runner";
import type { Runner } from "../../shared/runner";

export type StopSignal = "SIGTERM" | "SIGKILL";

export interface StopDeps {
  startTime: (pid: number) => Promise<string | undefined>;
  /** True only when the pid is Claude Code of the instance user. It runs before each signal. */
  isClaude: (pid: number) => Promise<boolean>;
  signal: (pid: number, sig: StopSignal) => Promise<void> | void;
  stillLive: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

const POLL_MS = 250;
const TERM_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5_000;

export const procStartTime = async (pid: number): Promise<string | undefined> => {
  try {
    return statStartTime(await readFile(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
};

/** True while the pid still has the start time that the caller saw: a reused pid is a different process. */
async function sameProcess(proc: LiveProcess, startTime: StopDeps["startTime"]): Promise<boolean> {
  return proc.procStart === undefined || (await startTime(proc.pid)) === proc.procStart;
}

async function waitGone(stopDeps: StopDeps, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += POLL_MS) {
    await stopDeps.sleep(POLL_MS);
    if (!(await stopDeps.stillLive())) return true;
  }

  return false;
}

/**
 * SIGTERM, then SIGKILL after 10 s. Before each signal, the pid must still have the start time that the caller saw, and
 * it must be Claude Code of the instance user. The instance user writes the live file, so its pid is only a claim.
 */
export async function linuxStopPid(
  proc: LiveProcess,
  deps: Partial<StopDeps> & Pick<StopDeps, "isClaude" | "signal" | "stillLive" | "sleep">,
): Promise<StopResult> {
  const stopDeps: StopDeps = { startTime: procStartTime, ...deps };
  const unchanged = async () => (await sameProcess(proc, stopDeps.startTime)) && (await stopDeps.isClaude(proc.pid));
  if (!(await unchanged())) return "changed";
  await stopDeps.signal(proc.pid, "SIGTERM");
  if (await waitGone(stopDeps, TERM_WAIT_MS)) return "stopped";
  if (!(await unchanged())) return "changed";
  await stopDeps.signal(proc.pid, "SIGKILL");
  return (await waitGone(stopDeps, KILL_WAIT_MS)) ? "stopped" : "stuck";
}

/** The reads that tell whose program a pid runs. `undefined` when a read fails. */
export interface ProcOwnerReads {
  /** The uid that owns /proc/<pid>. */
  ownerOf: (pid: number) => Promise<number | undefined>;
  /** The program of the pid, from the /proc/<pid>/exe link. */
  exeOf: (pid: number) => Promise<string | undefined>;
  realpath: (path: string) => Promise<string | undefined>;
}

/** The program path of an exe link. The kernel adds " (deleted)" when the file was removed, as an update does. */
export const exePath = (link: string): string => link.replace(/ \(deleted\)$/, "");

export const linuxOwnerReads: ProcOwnerReads = {
  async ownerOf(pid) {
    try {
      return (await stat(`/proc/${pid}`)).uid;
    } catch {
      return undefined;
    }
  },
  async exeOf(pid) {
    try {
      // readlink, not realpath: the program of an older running version can be deleted already.
      return exePath(await readlink(`/proc/${pid}/exe`));
    } catch {
      return undefined;
    }
  },
  async realpath(path) {
    try {
      return await realpath(path);
    } catch {
      return undefined;
    }
  },
};

/**
 * True when the pid is Claude Code of the user: /proc/<pid> has the uid (when one is given), and the program is inside
 * the folder of the real claude program. For the native install that folder holds every version, so an older running
 * version matches too. A read that fails gives false.
 */
export function claudeProcessCheck(options: {
  uid?: number;
  claudeBin: string;
  reads?: ProcOwnerReads;
}): (pid: number) => Promise<boolean> {
  const reads = options.reads ?? linuxOwnerReads;

  return async (pid) => {
    if (options.uid !== undefined && (await reads.ownerOf(pid)) !== options.uid) return false;
    const [exe, bin] = await Promise.all([reads.exeOf(pid), reads.realpath(options.claudeBin)]);
    if (exe === undefined || bin === undefined) return false;
    const dir = PathRules.for("posix").dirname(bin);
    return exe !== dir && within(exe, dir);
  };
}

/** Fixed places of the kill program. The node never searches PATH for it. */
export const KILL_PROGRAMS = ["/usr/bin/kill", "/bin/kill"] as const;

export const findKill = (exists: (path: string) => boolean = existsSync): string | undefined =>
  KILL_PROGRAMS.find((path) => exists(path));

const KILL_TIMEOUT_MS = 10_000;

/**
 * Sends a signal as the identity's user, so that the kernel refuses a process of anyone else. A node that switches user
 * runs `kill` through `asUser`. A node without a switch is that user already and signals itself. `undefined`: the node
 * must switch user but has no kill program. A failed signal is not an error: the wait for the process decides. An
 * identity with only one of uid and gid is refused: its signal rejects with `the node has no user switch`.
 */
export function userSignal(
  identity: Identity,
  options: { kill: string | undefined; run?: Runner },
): ((pid: number, sig: StopSignal) => Promise<void>) | undefined {
  if (identity.uid === undefined && identity.gid === undefined) {
    return (pid, sig) => {
      try {
        process.kill(pid, sig);
      } catch {
        // gone already, or not ours
      }

      return Promise.resolve();
    };
  }

  // A half identity names no user to switch to. It is refused as asUser refuses it, and never signals as the node.
  if (identity.uid === undefined || identity.gid === undefined)
    return () => Promise.reject(new Error("the node has no user switch"));
  const { kill } = options;
  if (kill === undefined) return undefined;
  const run = options.run ?? bunRunner;

  return async (pid, sig) => {
    const wrapped = asUser(identity, kill, ["-s", sig === "SIGTERM" ? "TERM" : "KILL", String(pid)]);
    await run(wrapped.cmd, wrapped.args, { env: wrapped.env, timeoutMs: KILL_TIMEOUT_MS });
  };
}

/**
 * The stop of a live session process on Linux. The identity check expects the uid of the identity, or the node's own
 * uid on a node without a user switch. Without a kill program for a user switch, nothing is signalled ("stuck").
 */
export function linuxStopper(options: {
  identity: Identity;
  claudeBin: string;
  stillLive: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  run?: Runner;
  reads?: ProcOwnerReads;
  /** The kill program. Defaults to `findKill()`. */
  kill?: string;
  startTime?: StopDeps["startTime"];
}): (proc: LiveProcess) => Promise<StopResult> {
  const kill = "kill" in options ? options.kill : findKill();
  const signal = userSignal(options.identity, { kill, run: options.run });
  const isClaude = claudeProcessCheck({
    uid: options.identity.uid ?? process.getuid?.(),
    claudeBin: options.claudeBin,
    reads: options.reads,
  });

  return async (proc) => {
    if (!signal) return "stuck";
    return linuxStopPid(proc, {
      isClaude,
      signal,
      stillLive: options.stillLive,
      sleep: options.sleep,
      ...(options.startTime ? { startTime: options.startTime } : {}),
    });
  };
}

/** Runs `claude` as the identity's user, with the clean environment of `asUser`. */
export const userRunner =
  (identity: Identity, claudeBin: string, run: Runner = bunRunner): ClaudeRun =>
  (args, options) => {
    const wrapped = asUser(identity, claudeBin, args);
    return run(wrapped.cmd, wrapped.args, { cwd: options.cwd, env: wrapped.env, timeoutMs: options.timeoutMs });
  };
