import type { HostInfo } from "../hosts";
import type { UpdateEntry } from "./api";
import { isRunning } from "./updatebanner";

/** Why starting a session or a clone on `host` now is risky, or undefined when it is not. */
export function busyReason(host: HostInfo | undefined, entry: UpdateEntry | undefined, now: Date): string | undefined {
  if (isRunning(entry, now)) return "is updating";
  if (host?.status === "restarting") return "is restarting";
  return undefined;
}

export type ReloadDecision = "none" | "reload" | "bar";

const MIN_GAP_MS = 30_000;

/**
 * What the page does when the hub runs another version than the one that served the page, or when the page's own build
 * is not the one the hub serves (`outdated`, from SvelteKit's version check). The second case catches a page that the
 * browser took from its cache: it runs old code, but its first answer from the hub already has the new version. A dialog that is open
 * gets a bar and no reload, so that a typed path is not lost. A reload within 30 seconds of the last one is
 * never repeated: it shows the bar, so that a hub that serves old files cannot make a loop.
 */
export function reloadDecision(options: {
  loaded: string | undefined;
  current: string | undefined;
  outdated?: boolean;
  dialogOpen: boolean;
  lastReloadAt: number;
  now: number;
}): ReloadDecision {
  const changed = !!options.loaded && !!options.current && options.loaded !== options.current;
  if (!changed && !options.outdated) return "none";
  if (options.dialogOpen || options.now - options.lastReloadAt < MIN_GAP_MS) return "bar";
  return "reload";
}

/** The names of the hosts in `list` that run on Windows, where an update restarts the sessions. */
export function windowsNames(list: { id: string; name: string }[], hosts: HostInfo[]): string[] {
  return list
    .filter((item) => hosts.find((host) => host.id === item.id)?.platform === "win32")
    .map((item) => item.name);
}
