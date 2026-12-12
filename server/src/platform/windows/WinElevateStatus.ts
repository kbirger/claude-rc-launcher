import type { Runner } from "../../shared/runner";
import type { ElevateServiceStatus } from "../../sudo";

/** The name of the Windows service that runs approved commands as SYSTEM. */
export const ELEVATE_SERVICE = "claude-rc-elevate";

/** The reason when the elevate service is missing, stopped or cannot be asked. */
export const ELEVATE_SERVICE_MISSING =
  "sudo requests need the claude-rc-elevate service; install it with install.ps1 -Sudo";

/**
 * The state of `sc.exe query` for a running service: `STATE : 4  RUNNING`. The label can depend on the language of
 * Windows, so only the number and the state name are read, as the `claude-rc` client does.
 */
const RUNNING = /:\s*4\s+RUNNING\b/;

/** Whether the elevate service of this Windows node runs. It asks the service manager with `sc.exe query`. */
export class WinElevateStatus implements ElevateServiceStatus {
  constructor(private readonly run: Runner) {}

  async refusal(): Promise<string | undefined> {
    try {
      const result = await this.run("sc.exe", ["query", ELEVATE_SERVICE]);
      return result.code === 0 && RUNNING.test(result.stdout) ? undefined : ELEVATE_SERVICE_MISSING;
    } catch {
      return ELEVATE_SERVICE_MISSING;
    }
  }
}
