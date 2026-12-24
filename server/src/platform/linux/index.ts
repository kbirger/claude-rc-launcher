// What index.ts may import from the Linux platform folder. Only index.ts imports this file, so the Windows binary does
// not contain the Linux driver. Like every file of platform/, it imports a feature only through its index.ts.
import type { Config } from "../../config";
import type { DirOwner, RunAsCheck } from "../../instances";
import { once } from "../../shared/once";
import { resolveWithinRoots } from "../../shared/paths";
import { createClientVersions, oneUpdater } from "../../updates";
import type { PlatformDriver } from "../driver";
import { withDirOwner } from "./asuser";
import { LinuxBackground } from "./LinuxBackground";
import { LinuxElevateSigners } from "./LinuxElevateSigners";
import { LinuxInstances } from "./LinuxInstances";
import type { LinuxMachine } from "./machine";
import { resolveDirOwner } from "./owner";
import { clientsOf, createServiceUpdater } from "./update";

export { LINUX_CONFIG_DEFAULTS } from "./config";
export { elevateMain } from "./elevatecommand";
export type { LinuxMachine } from "./machine";
export { sshdDropinMain } from "./sshdcommand";
export { linuxElevateInstaller, linuxHelperUpdate, linuxMachine, linuxSshdDropin } from "./wiring";

/**
 * The driver of a Linux node or hub: systemd units, the systemd updater and the Linux SSH wiring, on the parts of
 * `machine`. `runAs` limits the accounts that a request may run new sessions as. Building it reads no file and starts
 * no process.
 */
export function linuxDriver(cfg: Config, machine: LinuxMachine, runAs: RunAsCheck): PlatformDriver {
  const { run, isRoot, users, trust, updateEnv, sshDir } = machine;
  const instances = once(
    "instances",
    () => new LinuxInstances(cfg, run, resolveWithinRoots, { users, trust, isRoot, runAs, sshDir }),
  );
  // One environment for the updater and the client versions, as the node and the hub had before the driver.
  const clientVersions = once("clientVersions", () =>
    createClientVersions(updateEnv, { clients: () => clientsOf(updateEnv) }),
  );
  const background = LinuxBackground.forHost(machine.host);
  const backgroundPlatform = background && once("backgroundPlatform", () => background);
  // The dir owner is resolved once, at the first call, so that building the driver starts no process.
  let owner: Promise<DirOwner | undefined> | undefined;
  const dirOwner = () => (owner ??= resolveDirOwner(cfg, { isRoot, run }));

  return {
    instances: instances.create,
    updater: oneUpdater((hooks) => createServiceUpdater(updateEnv, hooks)),
    clientVersions: clientVersions.create,
    ...(backgroundPlatform ? { backgroundPlatform: backgroundPlatform.create } : {}),
    ssh: machine.ssh,
    processReader: machine.processReader,
    run,
    elevateSigners: () => new LinuxElevateSigners({ run, isRoot, exists: updateEnv.exists }),
    maintenanceSsh: machine.maintenanceSsh,
    dirOwner,
    // When the launcher runs as root for a non-root service user, the default identity is that user, not root.
    identityFor: withDirOwner((user) => instances.current().identityFor(user), dirOwner),
  };
}
