// What index.win.ts may import from the Windows platform folder: windowsDriver and the start-up steps that stay in
// the entry point. Only index.win.ts imports this file, so the Linux binaries do not contain the code of
// platform/windows/.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../config";
import { bunRunner, run, runAsync } from "../../shared/runner";
import { createClientVersions, oneUpdater } from "../../updates";
import type { PlatformDriver } from "../driver";
import { windowsClientLookup } from "./clients";
import { definitionStatus } from "./definition";
import { createWindowsSsh } from "./ssh";
import { planSessions, serviceAdminState } from "./token";
import { createWindowsUpdater, realWinUpdateEnv } from "./update";
import { WinBackground } from "./WinBackground";
import { taskkillTree, WinInstances } from "./WinInstances";
import { WinSshBridge } from "./WinSshBridge";

export { checkServiceAccount } from "./account";
export { windowsDataDir, WINDOWS_CONFIG_DEFAULTS } from "./config";
export { confirmPendingUpdate, UPDATE_EXIT_CODE } from "./update";

/**
 * The driver of a Windows node: managed processes, the WinSW updater and the Windows SSH wiring. It has no
 * `identityFor`, so the node has no cloner. `exitForUpdate` ends the process after an update, so that WinSW starts the
 * new binary. The entry point keeps `instances`, because it restores them and closes them at shutdown.
 */
export function windowsDriver(
  cfg: Config,
  options: { exitForUpdate(): void },
): PlatformDriver & { instances: WinInstances } {
  const { node: nodeConfig } = cfg;
  if (!nodeConfig) throw new Error("the configuration has no node section");

  const plan = planSessions(serviceAdminState());
  console.log(plan.log);

  const sshBridge = new WinSshBridge();

  const instances = new WinInstances(
    {
      roots: cfg.roots,
      serviceUser: cfg.serviceUser,
      serviceHome: cfg.serviceHome,
      claudeBin: cfg.claudeBin,
      claudeRcArgs: cfg.claudeRcArgs,
      namePrefix: cfg.namePrefix,
      instanceDir: join(nodeConfig.tls.stateDir, "instances"),
      serviceIsAdmin: plan.serviceIsAdmin,
      sshEnv: (id) => {
        if (sshBridge.env) return sshBridge.env(id);
        console.error(
          `instance ${id} has SSH requests on, but the node has no SSH link: it starts without the variables`,
        );
        return {};
      },
      sshRefusal: () => sshBridge.refusal(),
    },
    { killTree: taskkillTree(bunRunner), ...(plan.spawnRestricted ? { spawnRestricted: plan.spawnRestricted } : {}) },
  );

  const dataDir = nodeConfig.tls.stateDir;

  return {
    instances,
    updater: oneUpdater((hooks) =>
      createWindowsUpdater(
        realWinUpdateEnv({
          dataDir,
          scheduleExit: () => {
            options.exitForUpdate();
          },
        }),
        hooks,
      ),
    ),
    clientVersions: createClientVersions({ run, runAsync }, { clients: windowsClientLookup() }),
    ssh: (sshOptions) =>
      createWindowsSsh({ ...sshOptions, bridge: sshBridge, dir: sshOptions.dir ?? join(dataDir, "ssh") }),
    backgroundPlatform: new WinBackground({
      runner: () => instances.backgroundRunner(),
      owner: () => instances.backgroundOwner(),
    }),
    // Windows has no uid and gid to give a new folder, so the folder keeps the owner that Windows gives it.
    dirOwner: () => Promise.resolve(undefined),
    definition: () => definitionStatus({ exePath: process.execPath, readFile: (path) => readFileSync(path, "utf8") }),
  };
}
