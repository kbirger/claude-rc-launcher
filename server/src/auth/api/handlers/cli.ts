import type { Handler } from "hono";

/** The login of the CLI: the public OIDC client, or none when the hub runs in `trusted-network` mode. */
export type CliLogin = { issuer: string; clientId: string; roleScope?: string } | { trustedNetwork: true };

/** What the router puts on the context for this handler. */
export interface CliConfigVariables {
  cliLogin: CliLogin;
}

/**
 * What this hub offers the phone app. `api` is the version of the app's routes. `sshDevice`: the vault takes `device`
 * slots. `sudoDevices`: the routes of device-signed sudo tickets exist (phase 3).
 */
const APPROVER = { api: 1, sshDevice: true, sudoDevices: false } as const;

export const cliConfig: Handler<{ Variables: CliConfigVariables }> = (context) => {
  const login = context.var.cliLogin;
  if ("trustedNetwork" in login) return context.json({ login: "trusted-network", approver: APPROVER });
  const { issuer, clientId, roleScope } = login;
  return context.json({
    issuer,
    client_id: clientId,
    ...(roleScope ? { role_scope: roleScope } : {}),
    approver: APPROVER,
  });
};
