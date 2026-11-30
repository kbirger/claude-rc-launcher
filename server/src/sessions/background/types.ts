// The platform seam of background sessions. A BackgroundPlatform class (LinuxBackground.ts, and WinBackground.ts in
// win/) gives a ClaudeRun and a stop of a live process. start.ts runs the shared steps with them.
import type { Instances } from "../../instances";
import type { Identity } from "../../shared/asuser";
import type { Runner, RunResult } from "../../shared/runner";
import type { LiveProcess } from "../live";

export type StopResult = "stopped" | "changed" | "stuck";

export type ClaudeRun = (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>;

/** What a platform needs to know about the instance that owns the session. */
export interface BackgroundTarget {
  home: string;
  user?: string;
  claudeBin: string;
  identity?: Identity;
}

/** The steps that every platform shares and that a platform may need for its own pieces. */
export interface BackgroundCommon {
  findProcess: () => Promise<LiveProcess | undefined>;
  stillLive: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  run: Runner;
}

/** The parts of a background start or stop that depend on the platform. */
export interface BackgroundPieces {
  run: ClaudeRun;
  stopPid: (proc: LiveProcess) => Promise<StopResult>;
  ensureDaemon?: () => Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>;
  ownDaemonFails: boolean;
}

export interface BackgroundPlatform {
  /** The pieces for one session, or undefined if this host cannot run it. Undefined gives 501. */
  pieces(target: BackgroundTarget, instances: Instances, common: BackgroundCommon): BackgroundPieces | undefined;
}
