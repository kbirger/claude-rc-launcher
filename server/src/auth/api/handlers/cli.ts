import type { Handler } from "hono";

/** What the router puts on the context for this handler. */
export interface CliConfigVariables {
  cliLogin: { issuer: string; clientId: string; roleScope?: string };
}

export const cliConfig: Handler<{ Variables: CliConfigVariables }> = (context) => {
  const { issuer, clientId, roleScope } = context.var.cliLogin;

  return context.json({ issuer, client_id: clientId, ...(roleScope ? { role_scope: roleScope } : {}) });
};
