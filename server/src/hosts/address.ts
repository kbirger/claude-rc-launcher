import { LOCAL_HOST } from "../shared/hostid";
import type { HostRegistry } from "./HostRegistry";

/**
 * The address that a managed SSH target takes from its host: the host name of the URL of the host, without the brackets
 * of an IPv6 address. The address of `local` is never derived: the public URL names another machine.
 */
export function hostAddressOf(registry: Pick<HostRegistry, "get">, hostId: string): string | undefined {
  if (hostId === LOCAL_HOST) return undefined;
  const url = registry.get(hostId)?.host.url;

  try {
    return url ? new URL(url).hostname.replace(/^\[|\]$/g, "") : undefined;
  } catch {
    return undefined;
  }
}
