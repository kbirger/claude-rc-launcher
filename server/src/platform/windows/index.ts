// What index.win.ts may import from the Windows platform folder: windowsDriver and the start-up steps that stay in
// the entry point. Only index.win.ts imports this file, so the Linux binaries do not contain the code of
// platform/windows/.
import { join } from "node:path";
import type { Config } from "../../config";
import type { RunAsCheck } from "../../instances";
import { once } from "../../shared/once";
import { createClientVersions, oneUpdater } from "../../updates";
import type { PlatformDriver } from "../driver";
import type { WindowsMachine } from "./machine";
import { createWindowsSsh } from "./ssh";
import { planSessions } from "./token";
import { createWindowsUpdater } from "./update";
import { WinBackground } from "./WinBackground";
import { elevatePipeCall, WinElevateSigners } from "./WinElevateSigners";
import { WinElevateStatus } from "./WinElevateStatus";
import { taskkillTree, WinInstances } from "./WinInstances";
import { WinSshBridge } from "./WinSshBridge";

export { checkServiceAccount } from "./account";
export type { WinInstances } from "./WinInstances";
export { windowsDataDir, WINDOWS_CONFIG_DEFAULTS } from "./config";
export type { WindowsMachine } from "./machine";
export { confirmPendingUpdate, UPDATE_EXIT_CODE } from "./update";
export { windowsMachine } from "./wiring";

/** What the instance backend gets from the driver, besides the configuration. */
interface InstanceWiring {
  plan: ReturnType<typeof planSessions>;
  sshBridge: WinSshBridge;
  instanceDir: string;
  machine: WindowsMachine;
  runAs: RunAsCheck;
}

function windowsInstances(cfg: Config, { plan, sshBridge, instanceDir, machine, runAs }: InstanceWiring): WinInstances {
  const elevate = new WinElevateStatus(machine.run);
  return new WinInstances(
    {
      roots: cfg.roots,
      serviceUser: cfg.serviceUser,
      serviceHome: cfg.serviceHome,
      claudeBin: cfg.claudeBin,
      claudeRcArgs: cfg.claudeRcArgs,
      namePrefix: cfg.namePrefix,
      instanceDir,
      serviceIsAdmin: plan.serviceIsAdmin,
      runAs,
      sshEnv: (id, allow) => {
        if (sshBridge.env) return sshBridge.env(id, allow);
        console.error(
          `instance ${id} has SSH or sudo requests on, but the node has no control pipe: it starts without the variables`,
        );
        return {};
      },
      sshRefusal: () => sshBridge.refusal(),
      // The pipe must be open first. Then the elevate service must run, or no approved command can start.
      sudoGate: {
        refusal: async () => (await sshBridge.sudoRefusal()) ?? (await elevate.refusal()),
      },
    },
    {
      spawn: machine.spawn,
      snapshot: machine.snapshot,
      trust: machine.trust,
      killTree: taskkillTree(machine.run),
      ...(plan.spawnRestricted ? { spawnRestricted: plan.spawnRestricted } : {}),
    },
  );
}

/**
 * The driver of a Windows node: managed processes, the WinSW updater and the Windows SSH wiring. It has no
 * `identityFor`, so the node has no cloner. `exitForUpdate` ends the process after an update, so that WinSW starts the
 * new binary. The entry point restores the instances and closes them at shutdown. `startNode` gives them back to it.
 * Every part that reaches the machine comes from `machine`.
 */
export function windowsDriver(
  cfg: Config,
  options: { exitForUpdate(): void; machine: WindowsMachine; runAs: RunAsCheck },
): PlatformDriver<WinInstances> {
  const { node: nodeConfig } = cfg;
  if (!nodeConfig) throw new Error("the configuration has no node section");
  const { machine, runAs } = options;

  const plan = planSessions(machine.adminState(), machine.restrictedSpawn);
  console.log(plan.log);

  const sshBridge = new WinSshBridge();

  const instanceDir = join(nodeConfig.tls.stateDir, "instances");
  const instances = once("instances", () => windowsInstances(cfg, { plan, sshBridge, instanceDir, machine, runAs }));

  const clientVersions = once("clientVersions", () =>
    createClientVersions(machine.clientVersionIo, { clients: machine.clients }),
  );
  const backgroundPlatform = once(
    "backgroundPlatform",
    () =>
      new WinBackground({
        runner: () => instances.current().backgroundRunner(),
        owner: () => instances.current().backgroundOwner(),
      }),
  );
  const dataDir = nodeConfig.tls.stateDir;

  return {
    instances: instances.create,
    updater: oneUpdater((hooks) =>
      createWindowsUpdater(
        machine.updateEnv({
          dataDir,
          scheduleExit: () => {
            options.exitForUpdate();
          },
        }),
        hooks,
      ),
    ),
    clientVersions: clientVersions.create,
    ssh: (sshOptions) =>
      createWindowsSsh(
        { ...sshOptions, bridge: sshBridge, dir: sshOptions.dir ?? join(dataDir, "ssh") },
        machine.sshParts(sshOptions),
      ),
    backgroundPlatform: backgroundPlatform.create,
    processReader: machine.processReader,
    // Windows has no uid and gid to give a new folder, so the folder keeps the owner that Windows gives it.
    dirOwner: () => Promise.resolve(undefined),
    definition: machine.definition,
    run: machine.run,
    elevateSigners: () => new WinElevateSigners(elevatePipeCall(), machine.elevateConfigPresent),
    maintenanceSsh: machine.maintenanceSsh,
  };
}
