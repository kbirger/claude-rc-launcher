import type { LiveProcess } from "../live";
import { withSessionLock } from "./lock";
import { STOP_FAILURES, isServerSessionId, shortId, stopLive } from "./stop";
import type { ClaudeRun, StopResult } from "./types";

export { isServerSessionId, shortId };

export const resumeArgs = (sessionId: string): string[] => ["--bg", "--remote-control", "--resume", sessionId];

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

const fail = (status: 409 | 500 | 501 | 502, error: string): BackgroundResult => ({ ok: false, status, error });

/** Trust the folder, stop a live process if allowed, remove an old job and resume the session in the background. */
export async function startBackground(deps: BackgroundDeps): Promise<BackgroundResult> {
  if (isServerSessionId(deps.sessionId)) return fail(409, "A Remote Control server owns this session.");

  return withSessionLock(deps.lockKey, fail(409, "Another action for this session is already running."), async () => {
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

    if (live) {
      const outcome = await stopLive(live, { ...deps, sleep });
      if (outcome !== "stopped") return fail(STOP_FAILURES[outcome].status, STOP_FAILURES[outcome].error);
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
  });
}
