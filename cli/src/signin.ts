import type { CommandContext, HubContext } from "./context";
import { ExitError, LOGIN_MESSAGE, deleteCreds, isNetworkLogin, loadCreds, saveCreds } from "./creds";
import type { Credentials, NetworkCredentials } from "./creds";
import { HubError, hubClient } from "./hub";
import { trustedNetworkLogin } from "./networklogin";
import { login, logout, renew } from "./oidc";

/** Checks that the hub admits this machine, so that a login that cannot work fails now with the reason of the hub. */
async function checkTrustedNetwork(context: CommandContext, credentials: NetworkCredentials): Promise<void> {
  const { fetch: fetchImpl } = context.env;
  const noRenew = () => Promise.reject(new ExitError(LOGIN_MESSAGE, 2));
  const hub = hubClient({
    creds: credentials,
    save: () => {},
    renew: noRenew,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });

  try {
    await hub.request("GET", "/cli/api/me");
  } catch (error) {
    if (!(error instanceof HubError)) throw error;
    throw new ExitError(`${credentials.hub} runs without login, but it refused this machine: ${error.message}`, 1);
  }
}

/** The login at a hub without login, or `undefined` when the hub has an identity provider. */
async function networkSignIn(context: CommandContext, hub: string): Promise<NetworkCredentials | undefined> {
  const credentials = await trustedNetworkLogin(hub.replace(/\/+$/, ""), context.env.fetch ?? fetch);
  if (credentials) await checkTrustedNetwork(context, credentials);
  return credentials;
}

/** Signs in to `hub`: at a hub without login it saves the hub only, otherwise it signs in through the browser. */
async function signIn(context: CommandContext, hub: string): Promise<Credentials> {
  const { env, io, flags } = context;
  const credentials =
    (await networkSignIn(context, hub)) ??
    (await login({
      hub,
      noBrowser: !!flags["no-browser"],
      open: env.open,
      readLine: env.readLine,
      log: io.out,
      ...(env.fetch ? { fetch: env.fetch } : {}),
    }));
  saveCreds(env.credsFile, credentials);
  return credentials;
}

/** `claude-rc login`: the hub comes from `--hub`, or from the saved login when there is one. */
export async function loginCommand(context: CommandContext): Promise<number> {
  const hub = context.flags.hub ?? loadCreds(context.env.credsFile)?.hub;
  if (!hub) throw new ExitError("--hub <url> is required for the first login", 1);
  const credentials = await signIn(context, hub);
  const how = isNetworkLogin(credentials) ? " (the hub runs without login: it trusts this machine's address)" : "";
  context.io.out(`signed in to ${credentials.hub}${how}`);
  return 0;
}

/** `claude-rc logout`: revokes the saved login and deletes it. A trusted network login has nothing to revoke. */
export async function logoutCommand(context: CommandContext): Promise<number> {
  const { env, io } = context;
  const credentials = loadCreds(env.credsFile);
  if (credentials && !isNetworkLogin(credentials)) await logout(credentials, env.fetch);
  deleteCreds(env.credsFile);
  io.out("signed out");
  return 0;
}

/** The saved login. A new node has none yet: `node setup --hub <url>` signs in first and goes on with the setup. */
async function savedOrNewLogin(context: CommandContext): Promise<Credentials | undefined> {
  const saved = loadCreds(context.env.credsFile);
  const { name, args, flags } = context;
  if (saved || name !== "node" || args[0] !== "setup" || !flags.hub) return saved;
  return signIn(context, flags.hub);
}

/** The login of the user and a hub client that renews it. The login must be for the hub that `--hub` names. */
export async function openHubSession(context: CommandContext): Promise<HubContext> {
  const { env, flags } = context;
  const creds = await savedOrNewLogin(context);
  if (!creds) throw new ExitError(LOGIN_MESSAGE, 2);

  if (flags.hub && flags.hub.replace(/\/+$/, "") !== creds.hub)
    throw new ExitError(`the saved login is for ${creds.hub}. Run "claude-rc login --hub ${flags.hub}" first`, 1);

  const hub = hubClient({
    creds,
    save: (credentials) => {
      saveCreds(env.credsFile, credentials);
    },
    renew: (credentials) => renew(credentials, env.fetch),
    ...(env.fetch ? { fetch: env.fetch } : {}),
  });
  return { ...context, hub, creds };
}
