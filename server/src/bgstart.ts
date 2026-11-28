import type { ClaudeRun, StopResult } from "./bglinux";
import type { LiveProcess } from "./sessions/live";
import { envLine, execWord } from "./instances/unit";

/** A session id that a server created is a v5 uuid. Claude Code made the others. */
export const isServerSessionId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-5/.test(id);

export const shortId = (sessionId: string): string => sessionId.slice(0, 8);

export const resumeArgs = (sessionId: string): string[] => ["--bg", "--remote-control", "--resume", sessionId];

export const daemonUnitName = (user: string): string => `claude-rc-daemon-${user}.service`;

export function parseBackgrounded(
  stdout: string,
  sessionId: string,
  ownDaemonFails: boolean,
): { ok: true } | { ok: false; error: string } {
  if (stdout.includes("started a copy as")) {
    return { ok: false, error: "Claude Code started a copy of the session instead of the session itself." };
  }

  if (ownDaemonFails && stdout.includes("Starting background service")) {
    return { ok: false, error: "The session started outside the daemon unit. A node restart stops it." };
  }

  if (stdout.includes(`backgrounded · ${shortId(sessionId)}`)) return { ok: true };
  return { ok: false, error: "Claude Code did not start the session in the background." };
}

/** True when the output of `claude agents --json` lists a job for the session. */
export function hasJob(agentsJson: string, sessionId: string): boolean {
  try {
    const jobs: unknown = JSON.parse(agentsJson);
    return Array.isArray(jobs) && jobs.some((job) => (job as { sessionId?: unknown } | null)?.sessionId === sessionId);
  } catch {
    return false;
  }
}

/** Read the origin line of `claude daemon status`. No pid line means the daemon does not run. */
export function parseDaemonOrigin(statusStdout: string): "foreground" | "transient" | "other" | undefined {
  if (!/^pid:/m.test(statusStdout)) return undefined;
  const match = /^origin:\s*(\S+)/m.exec(statusStdout);
  if (!match) return undefined;
  if (match[1] === "foreground") return "foreground";
  if (match[1] === "transient") return "transient";
  return "other";
}

export function renderDaemonUnit(unit: {
  scope: "system" | "user";
  user: string;
  home: string;
  path: string;
  claudeBin: string;
}): string {
  const userScope = unit.scope === "user";
  return [
    "[Unit]",
    "Description=Claude Code background daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(userScope ? [] : [`User=${unit.user}`]),
    envLine("HOME", unit.home),
    envLine("PATH", unit.path),
    `ExecStart=${[unit.claudeBin, "daemon", "run"].map(execWord).join(" ")}`,
    "KillMode=process",
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    userScope ? "WantedBy=default.target" : "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export interface BackgroundDeps {
  sessionId: string;
  cwd: string;
  restart: boolean;
  run: ClaudeRun;
  findProcess: () => Promise<LiveProcess | undefined>;
  stopPid: (p: LiveProcess) => Promise<StopResult>;
  /** A missing step means no daemon step (Windows). */
  ensureDaemon?: () => Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>;
  trust: () => Promise<void>;
  ownDaemonFails: boolean;
  lockKey: string;
  sleep?: (ms: number) => Promise<void>;
}

export type BackgroundResult =
  { ok: true; short: string } | { ok: false; status: 409 | 500 | 501 | 502; error: string };

const COMMAND_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 45_000;
const STOP_WAIT_MS = 15_000;
const STOP_STEP_MS = 250;

const running = new Set<string>();

const fail = (status: 409 | 500 | 501 | 502, error: string): BackgroundResult => ({ ok: false, status, error });

/** Trust the folder, stop a live process if allowed, remove an old job and resume the session in the background. */
export async function startBackground(deps: BackgroundDeps): Promise<BackgroundResult> {
  if (isServerSessionId(deps.sessionId)) return fail(409, "A Remote Control server owns this session.");
  if (running.has(deps.lockKey)) return fail(409, "A start for this session is already running.");
  running.add(deps.lockKey);

  try {
    const short = shortId(deps.sessionId);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    const command = async (args: string[]) => {
      const result = await deps.run(args, { cwd: deps.cwd, timeoutMs: COMMAND_TIMEOUT_MS });
      return { ...result, failed: result.code !== 0 || result.timedOut === true };
    };

    const live = await deps.findProcess();
    if (live?.remoteControl) return fail(409, "This session is already remote controlled.");
    if (live && !deps.restart) return fail(409, "This session is running. Allow the restart to stop it first.");

    try {
      await deps.trust();
    } catch {
      return fail(500, "The folder of the session could not be trusted.");
    }

    if (live?.kind === "bg") {
      if ((await command(["stop", short])).failed)
        return fail(502, "Claude Code could not stop the background session.");
      let waited = 0;

      while ((await deps.findProcess()) !== undefined) {
        if (waited >= STOP_WAIT_MS) return fail(500, "The session did not stop.");
        await sleep(STOP_STEP_MS);
        waited += STOP_STEP_MS;
      }
    } else if (live) {
      if (live.procStart === undefined) return fail(409, "The session's process changed. Try again.");
      const stopped = await deps.stopPid(live);
      if (stopped === "changed") return fail(409, "The session's process changed. Try again.");
      if (stopped === "stuck") return fail(500, "The session did not stop.");
    }

    // Fail closed: without the job list, an old job could stay, and the resume would then start a lasting copy.
    const agents = await command(["agents", "--json", "--all"]);
    if (agents.failed) return fail(502, "Claude Code could not list the background jobs.");

    if (hasJob(agents.stdout, deps.sessionId) && (await command(["rm", short])).failed) {
      return fail(502, "Claude Code could not remove the old background job.");
    }

    if (deps.ensureDaemon) {
      const daemon = await deps.ensureDaemon();
      if (!daemon.ok) return fail(daemon.status, daemon.error);
    }

    const resumed = await deps.run(resumeArgs(deps.sessionId), { cwd: deps.cwd, timeoutMs: RESUME_TIMEOUT_MS });
    const parsed = parseBackgrounded(resumed.stdout, deps.sessionId, deps.ownDaemonFails);
    if (!parsed.ok) return fail(502, parsed.error);
    return { ok: true, short };
  } finally {
    running.delete(deps.lockKey);
  }
}
