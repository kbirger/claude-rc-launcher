// Windows pieces of background sessions: a runner for `claude` and a safe stop of a live session process.
// Nothing here calls a Windows API at import time, so the file imports safely on Linux.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ClaudeRun, StopResult } from "../bglinux";
import type { LiveProcess } from "../livesessions";
import { bunRunner } from "../runner";
import type { Runner } from "../runner";
import type { WinDeps } from "./instances";

/** Runs `claude` with the given spawn function. The output goes to a temp log file that is read and deleted at the end. */
export function winRunner(deps: {
  spawn: WinDeps["spawn"];
  killTree: WinDeps["killTree"];
  claudeBin: string;
  logDir: string;
}): ClaudeRun {
  return async (args, options) => {
    await mkdir(deps.logDir, { recursive: true });
    const logFile = join(deps.logDir, `${randomUUID()}.log`);
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const child = deps.spawn(deps.claudeBin, args, { cwd: options.cwd, logFile });
      let timedOut = false;
      const wasTimedOut = () => timedOut;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, options.timeoutMs);
      });
      const exitCode = await Promise.race([child.exited, timeout.then(() => undefined)]);

      if (wasTimedOut()) {
        await deps.killTree(child.pid).catch(() => {});
        const code = await Promise.race([
          child.exited,
          new Promise<number>((resolve) =>
            setTimeout(() => {
              resolve(124);
            }, 2000),
          ),
        ]);
        const stdout = await readFile(logFile, "utf8").catch(() => "");
        return { code: code || 124, stdout, stderr: "", timedOut: true };
      }

      const stdout = await readFile(logFile, "utf8").catch(() => "");
      return { code: exitCode ?? 0, stdout, stderr: "" };
    } catch (error) {
      return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    } finally {
      if (timer) clearTimeout(timer);
      await rm(logFile, { force: true }).catch(() => {});
    }
  };
}

const POLL_MS = 250;
const WAIT_MS = 5000;

/** The FILETIME of the process start, as a decimal string. `undefined` if the process is gone or the answer is bad. */
export function powershellFileTime(run: Runner = bunRunner): (pid: number) => Promise<string | undefined> {
  return async (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    const result = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`,
    ]);
    const text = result.stdout.trim();
    return result.code === 0 && /^\d+$/.test(text) ? text : undefined;
  };
}

/** Ends a live session process once. It kills only a pid that still has the start time that the caller saw. */
export async function winStopPid(
  proc: LiveProcess,
  deps: {
    fileTime?: (pid: number) => Promise<string | undefined>;
    kill: (pid: number) => void;
    stillLive: () => Promise<boolean>;
    sleep: (ms: number) => Promise<void>;
  },
): Promise<StopResult> {
  const fileTime = deps.fileTime ?? powershellFileTime();
  if (proc.procStart !== undefined && (await fileTime(proc.pid)) !== proc.procStart) return "changed";
  deps.kill(proc.pid);

  for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
    await deps.sleep(POLL_MS);
    if (!(await deps.stillLive())) return "stopped";
  }

  return "stuck";
}
