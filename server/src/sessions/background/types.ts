// The platform seam of background sessions. Linux (linux.ts) and Windows (win/background.ts) each give a ClaudeRun and a
// stop of a live process. start.ts runs the shared steps with them.
import type { RunResult } from "../../shared/runner";

export type StopResult = "stopped" | "changed" | "stuck";

export type ClaudeRun = (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>;
