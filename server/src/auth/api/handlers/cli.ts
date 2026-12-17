import type { Handler } from "hono";

/** The login of the CLI: the public OIDC client, or none when the hub runs in `trusted-network` mode. */
export type CliLogin =
  /** `appLogin`: the hub also logs the Android app in itself (`/auth/app/*`, spec 2026-12-16). */
  | { issuer: string; clientId: string; roleScope?: string; appLogin?: true }
  | { trustedNetwork: true }
  /** No CLI client: only the Android app, with the hub's own login. */
  | { hubLogin: true };

/** What the router puts on the context for this handler. */
export interface CliConfigVariables {
  cliLogin: CliLogin;
}

/**
 * What this hub offers the phone app. `api` is the version of the app's routes. `sshDevice`: the vault takes `device`
 * slots. `sudoDevices`: the routes of device-signed sudo tickets exist (phase 3).
 */
const APPROVER = { api: 1, sshDevice: true, sudoDevices: false } as const;

const APPROVER_WITH_LOGIN = { ...APPROVER, appLogin: true } as const;

export const cliConfig: Handler<{ Variables: CliConfigVariables }> = (context) => {
  const login = context.var.cliLogin;
  if ("trustedNetwork" in login) return context.json({ login: "trusted-network", approver: APPROVER });
  if ("hubLogin" in login) return context.json({ login: "hub", approver: APPROVER_WITH_LOGIN });
  const { issuer, clientId, roleScope, appLogin } = login;
  return context.json({
    issuer,
    client_id: clientId,
    ...(roleScope ? { role_scope: roleScope } : {}),
    approver: appLogin ? APPROVER_WITH_LOGIN : APPROVER,
  });
};
