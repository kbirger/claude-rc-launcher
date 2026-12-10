import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isObject } from "./json";

/** A login at a hub that runs without login (`user_auth.mode = "trusted-network"`). It holds no token. */
export interface NetworkCredentials {
  hub: string;
  login: "trusted-network";
}

/** What `claude-rc login` saves: an OIDC login, or the hub of a trusted network. */
export type Credentials = OidcCredentials | NetworkCredentials;

export const isNetworkLogin = (credentials: Credentials): credentials is NetworkCredentials => "login" in credentials;

export interface OidcCredentials {
  hub: string;
  issuer: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  idToken: string;
  refreshToken?: string;
  /** Epoch seconds at which the ID token expires. */
  expiresAt: number;
  /** The scope of the login. A refresh asks for the same scope. Credentials from an older client have none. */
  scope?: string;
}

/** An error that ends the program: code 1 is a failure, code 2 means that the user must log in again. */
export class ExitError extends Error {
  constructor(
    message: string,
    public code: 1 | 2,
  ) {
    super(message);
    this.name = "ExitError";
  }
}

export const LOGIN_MESSAGE = 'not signed in or the login expired: run "claude-rc login"';

/**
 * Where the credential file lives. The only environment variables the CLI reads are the ones that name the user's
 * standard configuration directory. The hub URL and tokens never come from the environment.
 */
export function credsPath(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === "win32")
    return path.win32.join(env.APPDATA ?? path.win32.join(home, "AppData", "Roaming"), "claude-rc", "credentials.json");
  return path.posix.join(posixConfigHome(env, home), "claude-rc", "credentials.json");
}

/** `XDG_CONFIG_HOME`, or `~/.config` when it is not set or empty. */
function posixConfigHome(env: Record<string, string | undefined>, home: string): string {
  const configHome = env.XDG_CONFIG_HOME;
  return configHome === undefined || configHome === "" ? path.posix.join(home, ".config") : configHome;
}

/** The hub of a trusted network login. Only the two fields are kept. */
function parseNetworkCredentials(parsed: Record<string, unknown>): NetworkCredentials {
  if (typeof parsed.hub !== "string" || !parsed.hub) throw new Error("hub");
  return { hub: parsed.hub, login: "trusted-network" };
}

/** The credentials of the file text. It throws when the text is not JSON or a required field is missing. */
function parseCredentials(text: string): Credentials {
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) throw new Error("not an object");
  if (parsed.login === "trusted-network") return parseNetworkCredentials(parsed);
  for (const key of ["hub", "issuer", "clientId", "tokenEndpoint", "idToken"])
    if (typeof parsed[key] !== "string" || !parsed[key]) throw new Error(key);
  if (typeof parsed.expiresAt !== "number") throw new Error("expiresAt");
  return parsed as unknown as Credentials;
}

export function loadCreds(file: string): Credentials | undefined {
  if (!existsSync(file)) return undefined;

  if (process.platform !== "win32" && statSync(file).mode & 0o077) {
    throw new ExitError(`${file} must not be accessible by group or others (chmod 600 ${file})`, 1);
  }

  try {
    return parseCredentials(readFileSync(file, "utf8"));
  } catch {
    throw new ExitError(`${file} is not valid. Delete it and run "claude-rc login"`, 1);
  }
}

export function saveCreds(file: string, credentials: Credentials): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(credentials, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function deleteCreds(file: string): void {
  rmSync(file, { force: true });
}
