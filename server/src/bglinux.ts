import { readFile } from "node:fs/promises";
import { asUser } from "./asuser";
import type { Identity } from "./asuser";
import { statStartTime } from "./livesessions";
import type { LiveProcess } from "./livesessions";
import { bunRunner } from "./runner";
import type { RunResult, Runner } from "./runner";

export type StopResult = "stopped" | "changed" | "stuck";

export interface StopDeps {
  startTime: (pid: number) => Promise<string | undefined>;
  signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => void;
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
async function sameProcess(p: LiveProcess, startTime: StopDeps["startTime"]): Promise<boolean> {
  return p.procStart === undefined || (await startTime(p.pid)) === p.procStart;
}

async function waitGone(d: StopDeps, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += POLL_MS) {
    await d.sleep(POLL_MS);
    if (!(await d.stillLive())) return true;
  }
  return false;
}

/** SIGTERM, then SIGKILL after 10 s. It signals only a pid that still has the start time that the caller saw. */
export async function linuxStopPid(
  p: LiveProcess,
  deps: Partial<StopDeps> & Pick<StopDeps, "signal" | "stillLive" | "sleep">,
): Promise<StopResult> {
  const d: StopDeps = { startTime: procStartTime, ...deps };
  if (!(await sameProcess(p, d.startTime))) return "changed";
  d.signal(p.pid, "SIGTERM");
  if (await waitGone(d, TERM_WAIT_MS)) return "stopped";
  if (!(await sameProcess(p, d.startTime))) return "changed";
  d.signal(p.pid, "SIGKILL");
  return (await waitGone(d, KILL_WAIT_MS)) ? "stopped" : "stuck";
}

export type ClaudeRun = (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>;

/** Runs `claude` as the identity's user, with the clean environment of `asUser`. */
export const userRunner =
  (identity: Identity, claudeBin: string, run: Runner = bunRunner): ClaudeRun =>
  (args, options) => {
    const wrapped = asUser(identity, claudeBin, args);
    return run(wrapped.cmd, wrapped.args, { cwd: options.cwd, env: wrapped.env, timeoutMs: options.timeoutMs });
  };
