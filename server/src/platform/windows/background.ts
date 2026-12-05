// Windows pieces of background sessions: a runner for `claude` and a safe stop of a live session process.
// Nothing here calls a Windows API at import time, so the file imports safely on Linux.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import type { ClaudeRun, LiveProcess, StopResult } from "../../sessions";
import { bunRunner } from "../../shared/runner";
import type { Runner } from "../../shared/runner";
import type { WinDeps } from "./WinInstances";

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
const QUERY_TIMEOUT_MS = 10_000;

/** What Windows says about a process: the FILETIME of its start (decimal), its program path and its owner. */
export interface WinProcessInfo {
  start: string;
  path: string;
  /** `DOMAIN\user`, or "" when Windows does not name the owner. */
  owner: string;
}

/**
 * One PowerShell call reads the start time, the program path and the owner of a pid. The owner comes from the CIM
 * method GetOwner, which needs no elevation for the account's own processes. The start time is sent as a string,
 * because a FILETIME is larger than a JSON number can hold exactly. `undefined` if the process is gone or the answer
 * is bad.
 */
export function powershellProcess(run: Runner = bunRunner): (pid: number) => Promise<WinProcessInfo | undefined> {
  return async (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return undefined;
    const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", processScript(pid)], {
      timeoutMs: QUERY_TIMEOUT_MS,
    });
    if (result.code !== 0 || result.timedOut) return undefined;
    return parseProcessInfo(result.stdout);
  };
}

/** The PowerShell script that prints the start time, the program path and the owner of `pid` as one JSON line. */
function processScript(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-Process -Id ${pid}`,
    `$c = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'`,
    "$o = Invoke-CimMethod -InputObject $c -MethodName GetOwner",
    "$u = ''",
    "if ($o.User) { $u = [string]$o.Domain + '\\' + [string]$o.User }",
    "[pscustomobject]@{ start = [string]$p.StartTime.ToFileTimeUtc(); path = [string]$p.Path; owner = $u } | ConvertTo-Json -Compress",
  ].join("; ");
}

/** The process info in the answer of `processScript`, or undefined when the answer is bad. */
function parseProcessInfo(stdout: string): WinProcessInfo | undefined {
  const info = jsonObject(stdout.trim());
  if (!info) return undefined;
  const { start, path, owner } = info;
  if (typeof start !== "string" || !/^\d+$/.test(start)) return undefined;
  if (typeof path !== "string" || typeof owner !== "string") return undefined;
  return { start, path, owner };
}

/** The JSON object in `text`, or undefined for anything else. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** An account name with or without its machine or domain prefix, in any case. Two prefixes must match too. */
function sameAccount(owner: string, user: string): boolean {
  const left = owner.toLowerCase();
  const right = user.toLowerCase();
  if (left === "" || right === "") return false;
  if (left.includes("\\") && right.includes("\\")) return left === right;
  return left.slice(left.lastIndexOf("\\") + 1) === right.slice(right.lastIndexOf("\\") + 1);
}

/** Whether the process has the start time that the caller saw (if any), runs `claude.exe` and belongs to `owner`. */
function isClaimedProcess(info: WinProcessInfo, procStart: string | undefined, owner: string): boolean {
  if (procStart !== undefined && info.start !== procStart) return false;
  if (win32.basename(info.path).toLowerCase() !== "claude.exe") return false;
  return sameAccount(info.owner, owner);
}

/**
 * Ends a live session process once. The instance user writes the live file, so its pid is only a claim. The pid must
 * still have the start time that the caller saw, run `claude.exe`, and belong to the service account (`owner`).
 * Otherwise it is "changed", and nothing is killed.
 */
export async function winStopPid(
  proc: LiveProcess,
  deps: {
    query?: (pid: number) => Promise<WinProcessInfo | undefined>;
    /** The service account. Without it, nothing is killed. */
    owner: string | undefined;
    kill: (pid: number) => void;
    stillLive: () => Promise<boolean>;
    sleep: (ms: number) => Promise<void>;
  },
): Promise<StopResult> {
  const query = deps.query ?? powershellProcess();
  const info = await query(proc.pid);
  if (!info || deps.owner === undefined) return "changed";
  if (!isClaimedProcess(info, proc.procStart, deps.owner)) return "changed";
  deps.kill(proc.pid);

  for (let waited = 0; waited < WAIT_MS; waited += POLL_MS) {
    await deps.sleep(POLL_MS);
    if (!(await deps.stillLive())) return "stopped";
  }

  return "stuck";
}
