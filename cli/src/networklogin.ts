import type { NetworkCredentials } from "./creds";
import { isObject, readJson } from "./json";

/**
 * The login at a hub without login (`user_auth.mode = "trusted-network"`), or `undefined` for any other hub. The hub
 * says which in `GET /cli/config`. Any failure here gives `undefined`: the OIDC login then reads the same address and
 * explains the problem. Nothing secret is sent, so a plain http address is fine.
 */
export async function trustedNetworkLogin(
  hub: string,
  fetchImpl: typeof fetch,
): Promise<NetworkCredentials | undefined> {
  try {
    const response = await fetchImpl(`${hub}/cli/config`, { redirect: "manual" });
    if (!response.ok) return undefined;
    const settings = await readJson(response);
    return isObject(settings) && settings.login === "trusted-network" ? { hub, login: "trusted-network" } : undefined;
  } catch {
    return undefined;
  }
}
