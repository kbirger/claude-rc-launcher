import type { LiveProcess } from "../live";
import { BackgroundStarter } from "./BackgroundStarter";
import { withSessionLock } from "./lock";
import { hasJob, parseBackgrounded, resumeArgs } from "./resume";
import { isServerSessionId, shortId } from "./stop";
import type { ClaudeRun, StopResult } from "./types";

export { isServerSessionId, shortId };
export { hasJob, parseBackgrounded, resumeArgs };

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

/** Trust the folder, stop a live process if allowed, remove an old job and resume the session in the background. */
export async function startBackground(deps: BackgroundDeps): Promise<BackgroundResult> {
  if (isServerSessionId(deps.sessionId))
    return { ok: false, status: 409, error: "A Remote Control server owns this session." };

  return withSessionLock(
    deps.lockKey,
    { ok: false, status: 409, error: "Another action for this session is already running." },
    () => new BackgroundStarter(deps).start(),
  );
}
