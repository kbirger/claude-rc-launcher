import type { Instances } from "../../instances";
import type {
  BackgroundCommon,
  BackgroundPieces,
  BackgroundPlatform,
  BackgroundTarget,
  ClaudeRun,
  LiveProcess,
} from "../../sessions";
import { powershellProcess, winStopPid } from "./background";

/** Background sessions on Windows: Claude Code runs as the service account, with no daemon step. */
export class WinBackground implements BackgroundPlatform {
  constructor(private readonly deps: { runner: () => ClaudeRun; owner: () => string | undefined }) {}

  /** Undefined when the runner cannot be built, for example when the service has no Claude Code program. */
  pieces(_target: BackgroundTarget, _instances: Instances, common: BackgroundCommon): BackgroundPieces | undefined {
    let run: ClaudeRun;

    try {
      run = this.deps.runner();
    } catch {
      return undefined;
    }

    return {
      run,
      // Only claude.exe of the service account, with the start time of the live file, is killed.
      stopPid: (proc: LiveProcess) =>
        winStopPid(proc, {
          query: powershellProcess(common.run),
          owner: this.deps.owner(),
          kill: (pid) => process.kill(pid),
          stillLive: common.stillLive,
          sleep: common.sleep,
        }),
      ownDaemonFails: false,
    };
  }
}
