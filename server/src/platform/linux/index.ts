// What index.ts may import from the Linux platform folder. Only index.ts imports this file, so the Windows binary does
// not contain the Linux driver. Until the rest of the Linux files move into this folder, this file imports them from
// their feature folders. Exception T in eslint.config.js allows that, and it goes away when they have moved.
import type { Config } from "../../config";
import { HostPlatform } from "../../shared/HostPlatform";
import { bunRunner } from "../../shared/runner";
import { createClientVersions } from "../../updates";
import type { PlatformDriver } from "../driver";
import { LinuxBackground } from "./LinuxBackground";
import { LinuxInstances } from "./LinuxInstances";
import { resolveDirOwner } from "./owner";
import { createLinuxSsh } from "./ssh";
import { clientsOf, createServiceUpdater } from "./update";
import { realUpdateEnv } from "./updateenv";

export { LINUX_CONFIG_DEFAULTS } from "./config";
export { sshdDropinMain } from "./sshdcommand";

/**
 * The driver of a Linux node or hub: systemd units, the systemd updater and the Linux SSH wiring. Building it reads no
 * file and starts no process. `host` decides the background sessions: a host without procfs, such as macOS, has none.
 */
export function linuxDriver(cfg: Config, host: HostPlatform = HostPlatform.current()): PlatformDriver {
  const instances = new LinuxInstances(cfg, bunRunner);
  // One environment for the updater and the client versions, as the node and the hub had before the driver.
  const updateEnv = realUpdateEnv(cfg);
  const backgroundPlatform = LinuxBackground.forHost(host);

  return {
    instances,
    updater: (hooks) => createServiceUpdater(updateEnv, hooks),
    clientVersions: createClientVersions(updateEnv, { clients: () => clientsOf(updateEnv) }),
    ...(backgroundPlatform ? { backgroundPlatform } : {}),
    ssh: createLinuxSsh,
    dirOwner: () => resolveDirOwner(cfg),
    identityFor: (user) => instances.identityFor(user),
  };
}
