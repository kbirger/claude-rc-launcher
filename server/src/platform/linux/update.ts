import type { AuthentikBlueprintSettings } from "../../config";
import type { RunResult } from "../../shared/runner";
import { SingleRunUpdater, UpdateRefused } from "../../updates";
import type { ReleaseIo, Updater, UpdateHooks } from "../../updates";
import type { BlueprintIo } from "./authentikupdate";
import { clientsOf, findClients } from "./clientsearch";
import type { FindClientsInput } from "./clientsearch";
import { SERVICE_BIN, SERVICE_UNIT, SERVICE_UNIT_PATH, STAY_ACTIVE_SECONDS, watchdogScript } from "./installedservice";
import { readBackLimit, ServiceUpdateRun } from "./ServiceUpdateRun";

export {
  clientsOf,
  findClients,
  readBackLimit,
  SERVICE_BIN,
  SERVICE_UNIT,
  SERVICE_UNIT_PATH,
  STAY_ACTIVE_SECONDS,
  watchdogScript,
};
export type { FindClientsInput };

/** What the updater needs from the machine. Commands in `run` already run as root, because the service does. */
export interface UpdateEnv extends ReleaseIo, Omit<FindClientsInput, "registered"> {
  platform: string;
  arch: string;
  execPath: string;
  version: string;
  scope: "system" | "user";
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
  if (env.scope !== "system")
    throw new UpdateRefused(409, "the update works for a system-scope service only (this service has scope user)");

  if (env.execPath !== SERVICE_BIN) {
    throw new UpdateRefused(
      409,
      `this process is not the installed service: it runs from ${env.execPath}, not ${SERVICE_BIN}`,
    );
  }

  if (!env.exists(SERVICE_UNIT_PATH))
    throw new UpdateRefused(409, `this process is not the installed service: ${SERVICE_UNIT_PATH} is missing`);
}

/**
 * Updates the machine it runs on from a GitHub release: the client copies first, then the service binary. A new
 * service binary is started by the watchdog, which restarts the service and rolls it back if it does not stay
 * active. Throws UpdateRefused for a request it does not take. Every other failure is a report with status `failed`.
 */
export function createServiceUpdater(env: UpdateEnv, hooks: UpdateHooks = {}): Updater {
  return new SingleRunUpdater({
    hooks,
    refuseUnlessInstalled: () => {
      refuseUnlessInstalled(env);
    },
    execute: (reporter, release) => new ServiceUpdateRun(env, reporter, release).execute(),
  });
}
