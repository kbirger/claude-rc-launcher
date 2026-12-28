import type { AuthentikBlueprintSettings } from "../../config";
import type { RunResult } from "../../shared/runner";
import { normalizeVersion } from "../../shared/versions";
import { RELEASE_TAG_RE, SingleRunUpdater, UpdateRefused, UpdateReporter } from "../../updates";
import type { ReleaseIo, Updater, UpdateHooks } from "../../updates";
import { fetchBlueprint } from "./authentikupdate";
import type { BlueprintIo } from "./authentikupdate";
import { BlueprintRecheck } from "./BlueprintRecheck";
import { clientsOf, findClients } from "./clientsearch";
import type { FindClientsInput } from "./clientsearch";
import {
  SERVICE_BIN,
  SERVICE_UNIT,
  SERVICE_UNIT_PATH,
  serviceLayout,
  STAY_ACTIVE_SECONDS,
  watchdogScript,
} from "./installedservice";
import type { ServiceLayout } from "./installedservice";
import { readBackLimit, ServiceUpdateRun } from "./ServiceUpdateRun";

export {
  clientsOf,
  findClients,
  readBackLimit,
  SERVICE_BIN,
  SERVICE_UNIT,
  SERVICE_UNIT_PATH,
  serviceLayout,
  STAY_ACTIVE_SECONDS,
  watchdogScript,
};
export type { FindClientsInput, ServiceLayout };

/**
 * What the updater needs from the machine. Commands in `run` run as the service: root in the system layout, the
 * service user in the user layout.
 */
export interface UpdateEnv extends ReleaseIo, Omit<FindClientsInput, "registered"> {
  platform: string;
  arch: string;
  execPath: string;
  version: string;
  /** Where the installed service lives: the system layout, or the user layout of a user-scope node. */
  layout: ServiceLayout;
  readFile(path: string): Uint8Array;
  /** The client paths in the client registry file (`pathEnv` is the service's own PATH, `homes` the service user's and root's). */
  registeredClients?(): string[];
  /** Like `run`, without blocking the event loop. When it is missing, callers fall back to `run`. */
  runAsync?(args: string[], opts?: { timeoutMs?: number }): Promise<RunResult>;
  /** Starts the watchdog script outside this service, so that it survives the restart. */
  startWatchdog(script: string): void;
  /** Only on the authentik host: the update then puts the release blueprint there and reads authentik back. */
  authentik?: AuthentikBlueprintSettings;
  /** The disk and network of the blueprint step. Needed with `authentik`. */
  blueprintIo?: BlueprintIo;
}

function refuseUnlessInstalled(env: UpdateEnv): void {
  if (env.platform !== "linux")
    throw new UpdateRefused(409, `the update works on Linux with systemd only (this is ${env.platform})`);
  const { bin, unitPath } = env.layout;

  if (env.execPath !== bin) {
    throw new UpdateRefused(409, `this process is not the installed service: it runs from ${env.execPath}, not ${bin}`);
  }

  if (!env.exists(unitPath))
    throw new UpdateRefused(409, `this process is not the installed service: ${unitPath} is missing`);
}

/** The later checks of authentik, only on the authentik host. */
function recheckOf(env: UpdateEnv, hooks: UpdateHooks): BlueprintRecheck | undefined {
  const { authentik, blueprintIo } = env;
  if (!authentik || !blueprintIo) return undefined;
  const reporter = new UpdateReporter(hooks);
  return new BlueprintRecheck({
    io: blueprintIo,
    settings: authentik,
    version: env.version,
    // A build from source has no release. A copy that runs from another place must not touch the blueprint folder.
    ...(RELEASE_TAG_RE.test(env.version) && env.execPath === env.layout.bin
      ? { runningBlueprint: () => fetchBlueprint(env, `v${normalizeVersion(env.version)}`) }
      : {}),
    report: (result) => {
      reporter.authentikCheck(result);
    },
  });
}

/**
 * Updates the machine it runs on from a GitHub release: the client copies first, then the service binary. A new
 * service binary is started by the watchdog, which restarts the service and rolls it back if it does not stay
 * active. Throws UpdateRefused for a request it does not take. Every other failure is a report with status `failed`.
 */
export function createServiceUpdater(env: UpdateEnv, hooks: UpdateHooks = {}): Updater {
  const recheck = recheckOf(env, hooks);
  return new SingleRunUpdater({
    hooks,
    background: recheck,
    refuseUnlessInstalled: () => {
      refuseUnlessInstalled(env);
    },
    execute: (reporter, release) => new ServiceUpdateRun(env, reporter, release, recheck).execute(),
  });
}
