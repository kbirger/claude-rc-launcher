import type { HostInfo } from "./api";

/** The hosts that can have sessions and instances. A hub that runs none of its own is only a hub, so it is left out. */
export const sessionHosts = (hosts: HostInfo[]): HostInfo[] => hosts.filter((host) => !host.hubOnly);

/**
 * The host to show after the host list changed. A selected host stays, whatever its status: presence events turn it
 * `restarting`, `offline` or `error` at once, and the user must not lose it during an update. The instance list and
 * the New dialog show an error for a host that does not answer. Only a host that is gone from the list, or that runs no
 * sessions, falls back: to local, or to the first node when the hub runs no sessions of its own.
 */
export function selectionAfter(hosts: HostInfo[], selected: string): string {
  const usable = sessionHosts(hosts);
  if (usable.some((host) => host.id === selected)) return selected;
  return usable.find((host) => host.id === "local")?.id ?? usable[0]?.id ?? "local";
}
