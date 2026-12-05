import type { CommandContext, HubContext } from "./context";
import { ExitError, LOGIN_MESSAGE, deleteCreds, loadCreds, saveCreds } from "./creds";
import type { Credentials } from "./creds";
import { hubClient } from "./hub";
import { login, logout, renew } from "./oidc";

/** Signs in to `hub` through the browser and saves the login. */
async function signIn(context: CommandContext, hub: string): Promise<Credentials> {
  const { env, io, flags } = context;
  const credentials = await login({
    hub,
    noBrowser: !!flags["no-browser"],
    open: env.open,
    readLine: env.readLine,
    log: io.out,
    ...(env.fetch ? { fetch: env.fetch } : {}),
  });
  saveCreds(env.credsFile, credentials);
  return credentials;
}

/** `claude-rc login`: the hub comes from `--hub`, or from the saved login when there is one. */
export async function loginCommand(context: CommandContext): Promise<number> {
  const hub = context.flags.hub ?? loadCreds(context.env.credsFile)?.hub;
  if (!hub) throw new ExitError("--hub <url> is required for the first login", 1);
  const credentials = await signIn(context, hub);
  context.io.out(`signed in to ${credentials.hub}`);
  return 0;
}

/** `claude-rc logout`: revokes the saved login and deletes it. */
export async function logoutCommand(context: CommandContext): Promise<number> {
  const { env, io } = context;
  const credentials = loadCreds(env.credsFile);
  if (credentials) await logout(credentials, env.fetch);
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
