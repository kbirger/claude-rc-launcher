// What index.ts may import from the Linux platform folder. Only index.ts imports this file, so the Windows binary does
// not contain the Linux driver. Like every file of platform/, it imports a feature only through its index.ts.
import type { Config } from "../../config";
import type { DirOwner } from "../../instances";
import { HostPlatform } from "../../shared/HostPlatform";
import { once } from "../../shared/once";
import { bunRunner } from "../../shared/runner";
import { createClientVersions, oneUpdater } from "../../updates";
import type { PlatformDriver } from "../driver";
import { withDirOwner } from "./asuser";
import { LinuxBackground } from "./LinuxBackground";
import { LinuxInstances } from "./LinuxInstances";
import { LinuxProcessReader } from "./LinuxProcessReader";
import { resolveDirOwner } from "./owner";
import { clientsOf, createServiceUpdater } from "./update";
import { realUpdateEnv } from "./updateenv";
import { createLinuxSsh } from "./wiring";

export { LINUX_CONFIG_DEFAULTS } from "./config";
export { elevateMain } from "./elevatecommand";
export { sshdDropinMain } from "./sshdcommand";
export { realElevateInstaller, realSshdDropin } from "./wiring";

/**
 * The driver of a Linux node or hub: systemd units, the systemd updater and the Linux SSH wiring. Building it reads no
 * file and starts no process. `host` decides the background sessions: a host without procfs, such as macOS, has none.
 */
export function linuxDriver(cfg: Config, host: HostPlatform = HostPlatform.current()): PlatformDriver {
  const instances = once("instances", () => new LinuxInstances(cfg, bunRunner));
  // One environment for the updater and the client versions, as the node and the hub had before the driver.
  const updateEnv = realUpdateEnv(cfg);
  const clientVersions = once("clientVersions", () =>
    createClientVersions(updateEnv, { clients: () => clientsOf(updateEnv) }),
  );
  const background = LinuxBackground.forHost(host);
  const backgroundPlatform = background && once("backgroundPlatform", () => background);
  // The dir owner is resolved once, at the first call, so that building the driver starts no process.
  let owner: Promise<DirOwner | undefined> | undefined;
  const dirOwner = () => (owner ??= resolveDirOwner(cfg));

  return {
    instances: instances.create,
    updater: oneUpdater((hooks) => createServiceUpdater(updateEnv, hooks)),
    clientVersions: clientVersions.create,
    ...(backgroundPlatform ? { backgroundPlatform: backgroundPlatform.create } : {}),
    ssh: createLinuxSsh,
    processReader: () => new LinuxProcessReader(),
    dirOwner,
    // When the launcher runs as root for a non-root service user, the default identity is that user, not root.
    identityFor: withDirOwner((user) => instances.current().identityFor(user), dirOwner),
  };
}
