import type { Handler } from "hono";

/** The login of the CLI: the public OIDC client, or none when the hub runs in `trusted-network` mode. */
export type CliLogin = { issuer: string; clientId: string; roleScope?: string } | { trustedNetwork: true };

/** What the router puts on the context for this handler. */
export interface CliConfigVariables {
  cliLogin: CliLogin;
}

export const cliConfig: Handler<{ Variables: CliConfigVariables }> = (context) => {
  const login = context.var.cliLogin;
  if ("trustedNetwork" in login) return context.json({ login: "trusted-network" });
  const { issuer, clientId, roleScope } = login;
  return context.json({ issuer, client_id: clientId, ...(roleScope ? { role_scope: roleScope } : {}) });
};
