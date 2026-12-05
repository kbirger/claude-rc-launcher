import { isObject } from "../shared/requests";
import type { HostRegistry } from "./HostRegistry";

const DEFAULT_TIMEOUT_MS = 3_000;

/** Asks a node for its version. A node that does not answer in time, or answers with no version, gives `undefined`. */
export function nodeProbe(
  registry: Pick<HostRegistry, "get">,
  timeoutMs: number | undefined,
): (host: string) => Promise<string | undefined> {
  return async (host) => {
    try {
      const response = await registry.get(host)?.client.call("GET", "/api/node", {
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      const value = response && isObject(response.body) ? response.body.version : undefined;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };
}
