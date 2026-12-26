import os from "node:os";
import type { ConfigDefaults } from "../../config";
import { HUB_STATE_DIR } from "../../config";

/** The defaults of a Linux machine: hub mode, systemd units, and Linux paths. The twin of `WINDOWS_CONFIG_DEFAULTS`. */
export const LINUX_CONFIG_DEFAULTS: ConfigDefaults = {
  name: "Linux",
  mode: "hub",
  hubAllowed: true,
  refusedInstanceKeys: [],
  stateDir: HUB_STATE_DIR,
  serviceUser: () => "root",
  serviceHome: (user) => (user === "root" ? "/root" : `/home/${user}`),
  claudeBin: (home) => `${home}/.local/bin/claude`,
  processAccount: () => {
    const { username, homedir } = os.userInfo();
    return { name: username, home: homedir };
  },
  systemd: {
    unitDir: (scope, home) => (scope === "user" ? `${home}/.config/systemd/user` : "/etc/systemd/system"),
    servicePath: (home) => `${home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  },
};
