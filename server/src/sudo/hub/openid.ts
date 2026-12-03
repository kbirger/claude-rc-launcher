import * as client from "openid-client";
import type { SudoSettings } from "../../config";
import type { SudoExchange } from "./SudoService";

/** Discovery of the authentik application of sudo. It is lazy and cached on success, so the hub starts without authentik. */
export function sudoDiscover(settings: SudoSettings): () => Promise<client.Configuration> {
  const issuer = new URL(settings.issuer);
  let pending: Promise<client.Configuration> | undefined;

  return () => {
    pending ??= client
      .discovery(
        issuer,
        settings.clientId,
        settings.clientSecret,
        undefined,
        // loadConfig only allows http: for loopback or OIDC_ALLOW_INSECURE
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- openid-client marks it deprecated only to make it stand out; its documentation shows this use for an http issuer
        issuer.protocol === "http:" ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((error: unknown) => {
        pending = undefined;
        throw error;
      });
    return pending;
  };
}

/** The code exchange. It checks the state, the nonce and the PKCE verifier. */
export const sudoExchange: SudoExchange = (config, callbackUrl, checks) =>
  client.authorizationCodeGrant(config, callbackUrl, checks);
