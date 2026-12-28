import type { Instances } from "./types";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Refreshes the daemon units and then the units of the instances at the start of a node or a hub, when the instances can
 * do that. The call goes after the caller goes on, so a slow systemctl never delays the start. The promise never
 * rejects: a failure is one line to `log`, and it does not stop the other refresh.
 */
export function refreshDaemonUnits(
  instances: Instances,
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): Promise<void> {
  return Promise.resolve()
    .then(() => instances.refreshDaemonUnits?.(log))
    .catch((error: unknown) => {
      log(`daemon units: cannot refresh: ${messageOf(error)}`);
    })
    .then(() => instances.refreshInstanceUnits?.(log))
    .catch((error: unknown) => {
      log(`instance units: cannot refresh: ${messageOf(error)}`);
    });
}
