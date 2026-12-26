import os from "node:os";
import path from "node:path";
import type { ConfigDefaults } from "../../config";

/** Where a Windows node keeps its certificate and instance state, when `tls.state_dir` is not set. */
export const windowsDataDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.win32.join(env.ProgramData ?? "C:\\ProgramData", "claude-rc-launcher");

/** The defaults of a Windows node: node mode only, no systemd, and Windows paths. */
export const WINDOWS_CONFIG_DEFAULTS: ConfigDefaults = {
  name: "Windows",
  mode: "node",
  hubAllowed: false,
  refusedInstanceKeys: ["scope", "unit_dir", "service_path", "ssh_auth_sock"],
  get stateDir() {
    return windowsDataDir();
  },
  serviceUser: () => os.userInfo().username,
  serviceHome: () => os.homedir(),
  claudeBin: (home) => path.win32.join(home, ".local", "bin", "claude.exe"),
  processAccount: () => ({ name: os.userInfo().username, home: os.homedir() }),
};
