import { shortId } from "./stop";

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
