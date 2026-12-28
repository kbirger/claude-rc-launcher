import os from "node:os";
import type { RoleSettings } from "../roles";
import { HOST_ID_RE, LOCAL_HOST } from "../shared/hostid";
import { checkUrl } from "./checkurl";
import { parseHosts } from "./hosts";
import { InstanceParser } from "./InstanceParser";
import type { InstanceSettings } from "./InstanceParser";
import { parseNode } from "./node";
import { isAbs, isObject, Tbl } from "./Tbl";
import { parseUserAuth } from "./userauth";

export { hostUrlProblem } from "./hosts";

export type HostAuth = { type: "hub_key" } | { type: "secret"; secret: string };
export interface HostConfig {
  id: string;
  name: string;
  url: string;
  ca: string;
  serverName?: string;
  auth: HostAuth;
}

export interface OidcUserAuth {
  mode: "oidc";
  oidc: { issuer: string; clientId: string; clientSecret: string; allowInsecure: boolean };
  sessionSecret: string;
  /** Lifetime of the browser session cookie, in hours. `parseConfig` always sets it. A hand-made config can leave it out (12). */
  sessionTtlHours?: number;
  roles?: RoleSettings;
  allowedUsers?: string[];
}

export interface ProxyJwtUserAuth {
  mode: "proxy-jwt";
  header: string;
  jwksUrl: string;
  issuer: string;
  audience: string;
  trustedPeers: string[];
  logoutUrl?: string;
  roles?: RoleSettings;
  allowedUsers?: string[];
}

/**
 * No login: every request from a trusted network address acts as `admin`. For a quick start without an identity
 * provider. `trustedPeers` holds only loopback, private, Tailscale and unique-local ranges.
 */
export interface TrustedNetworkUserAuth {
  mode: "trusted-network";
  trustedPeers: string[];
  roles?: undefined;
  allowedUsers?: undefined;
}

export type UserAuthSettings = OidcUserAuth | ProxyJwtUserAuth | TrustedNetworkUserAuth;

export interface NodeConfig {
  tls: { stateDir: string; names: string[] };
  auth: {
    hubKeys: string[];
    secretHashes: string[];
  };
}

export interface Config {
  mode: "hub" | "node";
  name: string;
  port: number;
  host: string;
  publicUrl: string;
  roots: string[];
  scope: "system" | "user";
  unitDir: string;
  serviceUser: string;
  /**
   * `instance.allowed_run_as`: the accounts that the node runs sessions as. Missing in the file: the entry point sets the
   * default, every account on a Linux node that runs as root or on a Windows node, else only `serviceUser`.
   */
  allowedRunAs?: "any" | string[];
  serviceHome: string;
  servicePath: string;
  sshAuthSock?: string;
  claudeBin: string;
  claudeRcArgs: string[];
  namePrefix: string;
  /** Whether the node puts the `ssh-access` skill into the home of the users that its instances run as. */
  installSkill?: boolean;
  /** Whether the node writes the ssh config of the targets for its account. `parseConfig` always sets it. */
  installSshConfig?: boolean;
  userAuth?: UserAuthSettings; // hub
  node?: NodeConfig; // node
  hosts: HostConfig[]; // hub; [] otherwise
  stateDir: string; // hub: holds managed hosts. Node: unused (see node.tls.stateDir)
  cliAuth?: CliAuthSettings; // hub: present when CLI login is enabled
  sudo?: SudoSettings; // hub: present when sudo approval is set up
  authentik?: AuthentikBlueprintSettings; // hub or node: present on the authentik host only
  /**
   * Hub only. `none`: the hub runs no sessions of its own, and the host `local` is only the hub process (its version
   * and its update). Missing: `embedded`, the hub is a host with sessions too.
   */
  localNode?: LocalNodeSetting;
  /** Hub only: the host that runs `ssh` for maintenance grants. Missing: `local`, or no host when `localNode` is `none`. */
  sshMaintenanceNode?: string;
}

export type LocalNodeSetting = "embedded" | "none";

/** True for a hub that runs no sessions of its own. */
export const isHubOnly = (cfg: Pick<Config, "localNode">): boolean => cfg.localNode === "none";

/**
 * The authentik host: where the update puts the release blueprint, and how it reads authentik back. `folder` holds
 * `sudo.yaml`. It is the `claude-rc` folder inside the folder that authentik watches. The token only has view rights.
 */
export interface AuthentikBlueprintSettings {
  folder: string;
  url: string;
  /** The file with the view-only API token. The update reads it, so the token is not held in the config. */
  tokenFile: string;
}

/** The authentik application that signs the sudo requests. Its client has a secret, for the code exchange. */
export interface SudoSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** The public OIDC client that the command-line client signs in with. It has no secret. */
export interface CliAuthSettings {
  issuer: string;
  clientId: string;
  jwksUrl: string;
}

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(`Invalid configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

/** Reads a file referenced from the config. The implementation resolves relative paths and checks permissions. */
export interface ConfigIo {
  readFile(path: string, kind: "secret" | "public"): string;
}

/** The keys of the `[cli_auth.oidc]` table. */
function readCliClient(table: Tbl): CliAuthSettings | undefined {
  const allowInsecure = table.bool("allow_insecure") ?? false;
  const issuer = table.str("issuer", { req: true });
  const clientId = table.str("client_id", { req: true });
  const jwksUrl = table.str("jwks_url", { req: true });
  if (issuer)
    checkUrl(table, "issuer", issuer, { allowInsecure, hint: ", or when cli_auth.oidc.allow_insecure = true is set" });
  if (jwksUrl) checkUrl(table, "jwks_url", jwksUrl);
  table.finish();
  return issuer && clientId && jwksUrl ? { issuer, clientId, jwksUrl } : undefined;
}

/** The `[cli_auth.oidc]` table: the public client of the command-line client. A missing table is a problem. */
function readCliOidc(cliAuth: Tbl): CliAuthSettings | undefined {
  const table = cliAuth.table("oidc");

  if (!table) {
    cliAuth.problems.push("cli_auth.oidc is required");
    return undefined;
  }

  return readCliClient(table);
}

function parseCliAuth(tbl: Tbl): CliAuthSettings | undefined {
  const cliAuth = tbl.table("cli_auth");
  if (!cliAuth) return undefined;
  const settings = readCliOidc(cliAuth);
  cliAuth.finish();
  return settings;
}

function parseSudo(tbl: Tbl): SudoSettings | undefined {
  const sudo = tbl.table("sudo");
  if (!sudo) return undefined;
  const issuer = sudo.str("issuer", { req: true });
  const clientId = sudo.str("client_id", { req: true });
  const clientSecret = sudo.file("client_secret_file", "secret", { req: true });
  if (issuer) checkUrl(sudo, "issuer", issuer);
  sudo.finish();
  return issuer && clientId && clientSecret ? { issuer, clientId, clientSecret } : undefined;
}

/** An absolute path from the file, or `undefined` with a problem when the value is a path that is not absolute. */
function checkedAbsolute(table: Tbl, key: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (isAbs(value)) return value;
  table.problems.push(`${table.path(key)} must be an absolute path: ${value}`);
  return undefined;
}

function parseAuthentikBlueprint(tbl: Tbl): AuthentikBlueprintSettings | undefined {
  const table = tbl.table("authentik_blueprint");
  if (!table) return undefined;
  const folder = table.str("folder", { req: true });
  const url = table.str("url", { req: true });
  // The token file is not read here. A missing or unreadable file must not stop the agent: the update step reads it
  // and reports the reason in its own result.
  const tokenFile = table.str("token_file", { req: true });
  const absoluteFolder = checkedAbsolute(table, "folder", folder);
  const absoluteTokenFile = checkedAbsolute(table, "token_file", tokenFile);
  if (url) checkUrl(table, "url", url);
  table.finish();
  return absoluteFolder && url && absoluteTokenFile
    ? { folder: absoluteFolder, url, tokenFile: absoluteTokenFile }
    : undefined;
}

/** The state folder of a hub. A hub runs on Linux only, so this value does not depend on the platform defaults. */
export const HUB_STATE_DIR = "/var/lib/claude-rc-launcher";

/** What an entry point supplies to the parser: the defaults and the refusals of the platform the config is for. */
export interface ConfigDefaults {
  /** The name in error messages, for example "Windows". */
  readonly name: string;
  readonly mode: "hub" | "node";
  readonly hubAllowed: boolean;
  /** [instance] keys that are an error on this platform. */
  readonly refusedInstanceKeys: readonly string[];
  /** The node state folder, the default of tls.state_dir. */
  readonly stateDir: string;
  serviceUser(): string;
  serviceHome(user: string): string;
  claudeBin(home: string): string;
  /** The account that this process runs as. A hub without sessions belongs to it. */
  processAccount(): { name: string; home: string };
  /** The systemd values. Undefined: unitDir and servicePath are "", scope is "system" and sshAuthSock is undefined. */
  readonly systemd?: {
    unitDir(scope: "system" | "user", home: string): string;
    servicePath(home: string): string;
  };
}

/**
 * `defaults` is the platform the file is read for. It is explicit, not read from the host, so a config parses the
 * same wherever the code runs.
 */
export interface ParseOptions {
  defaults: ConfigDefaults;
}

type GeneralSettings = Pick<Config, "mode" | "name" | "port" | "host" | "publicUrl">;

/** The fields of `Config` that only one mode has, or that have another meaning in each mode. */
type ModeSettings = Pick<Config, "stateDir" | "hosts"> &
  Partial<Pick<Config, "userAuth" | "node" | "cliAuth" | "sudo" | "authentik" | "localNode" | "sshMaintenanceNode">>;

const HUB_ONLY_KEYS = ["user_auth", "hub_auth", "hosts", "cli_auth", "sudo", "state_dir", "local_node", "ssh"];
const NODE_ONLY_KEYS = ["tls", "node_auth"];

const HUB_AUTH_REMOVED =
  "hub_auth was removed: the hub now signs each request with its own key. Hosts use the hub key (auth type hub_key), so delete the [hub_auth] section";

/** Reports each key that is in the file, and marks all of them as read. */
function refuseKeys(tbl: Tbl, keys: string[], reason: string): void {
  for (const key of keys) if (tbl.has(key)) tbl.problems.push(`${key} ${reason}`);
  tbl.skip(...keys);
}

function parseMode(tbl: Tbl, defaults: ConfigDefaults): Config["mode"] {
  const raw = tbl.str("mode") ?? defaults.mode;
  if (raw !== "hub" && raw !== "node") tbl.problems.push(`mode must be "hub" or "node"`);
  if (!defaults.hubAllowed && raw === "hub")
    tbl.problems.push(`mode must be "node": a ${defaults.name} machine runs as a node only`);
  return raw === "node" ? "node" : "hub";
}

/** The top-level keys that both modes have: the mode, the name, the listen address and the public URL. */
function parseGeneral(tbl: Tbl, defaults: ConfigDefaults): GeneralSettings {
  const mode = parseMode(tbl, defaults);
  const name = tbl.str("name") ?? os.hostname();
  const port = tbl.port("port") ?? 8080;
  const host = tbl.str("host") ?? "0.0.0.0";
  const publicUrl = tbl.str("public_url", { req: mode === "hub" }) ?? "";
  if (mode === "node" && publicUrl) tbl.problems.push("public_url is not allowed in node mode");
  return { mode, name, port, host, publicUrl };
}

/** The sections of a node file. The hub sections are an error. */
function parseNodeSettings(tbl: Tbl, defaults: ConfigDefaults): ModeSettings {
  refuseKeys(tbl, HUB_ONLY_KEYS, "is not allowed in node mode");
  const node = parseNode(tbl, defaults);
  const authentik = parseAuthentikBlueprint(tbl);
  return { stateDir: HUB_STATE_DIR, hosts: [], ...(node ? { node } : {}), ...(authentik ? { authentik } : {}) };
}

/** A hub without login has no CLI login either: the CLI passes the same trusted network check as the browser. */
function refuseCliLoginWithoutLogin(tbl: Tbl, userAuth: UserAuthSettings | undefined, cliAuth: unknown): void {
  if (userAuth?.mode !== "trusted-network" || cliAuth === undefined) return;
  tbl.problems.push(
    'cli_auth is not allowed when user_auth.mode = "trusted-network": the CLI passes the same trusted network check as the browser',
  );
}

/** `local_node`: whether the hub runs sessions of its own. Missing gives undefined, which means `embedded`. */
function parseLocalNode(tbl: Tbl): LocalNodeSetting | undefined {
  const raw = tbl.str("local_node");
  if (raw === undefined || raw === "embedded" || raw === "none") return raw;
  tbl.problems.push(`local_node must be "embedded" or "none"`);
  return undefined;
}

/** The `[ssh]` table of a hub: the host that runs `ssh` for maintenance grants. */
function parseMaintenanceNode(tbl: Tbl, localNode: LocalNodeSetting | undefined): string | undefined {
  const table = tbl.tableOrEmpty("ssh");
  const node = table.str("maintenance_node");
  table.finish();
  if (node !== undefined && !HOST_ID_RE.test(node))
    tbl.problems.push(`${table.path("maintenance_node")} must match ${HOST_ID_RE.source}`);
  if (node === LOCAL_HOST && localNode === "none")
    tbl.problems.push(`${table.path("maintenance_node")} cannot be "local" when local_node = "none"`);
  return node;
}

/** The sections of a hub file. The node sections are an error. */
function parseHubSettings(tbl: Tbl): ModeSettings {
  refuseKeys(tbl, NODE_ONLY_KEYS, "is only allowed in node mode");
  if (tbl.has("hub_auth")) tbl.problems.push(HUB_AUTH_REMOVED);
  tbl.skip("hub_auth");
  const localNode = parseLocalNode(tbl);
  const sshMaintenanceNode = parseMaintenanceNode(tbl, localNode);
  return {
    ...parseHubServices(tbl),
    ...(localNode ? { localNode } : {}),
    ...(sshMaintenanceNode ? { sshMaintenanceNode } : {}),
  };
}

/** The state folder, the hosts and the logins of a hub. */
function parseHubServices(tbl: Tbl): ModeSettings {
  const stateDir = tbl.absStr("state_dir") ?? HUB_STATE_DIR;
  const cliAuth = parseCliAuth(tbl);
  const sudo = parseSudo(tbl);
  const authentik = parseAuthentikBlueprint(tbl);
  const hosts = parseHosts(tbl);
  const userAuth = parseUserAuth(tbl);
  refuseCliLoginWithoutLogin(tbl, userAuth, cliAuth);

  return {
    stateDir,
    hosts,
    ...(userAuth ? { userAuth } : {}),
    ...(cliAuth ? { cliAuth } : {}),
    ...(sudo ? { sudo } : {}),
    ...(authentik ? { authentik } : {}),
  };
}

/**
 * The instance settings of a hub that runs no sessions. They describe the account of the process, because the update
 * works in its home: an account other than root has the layout of a user unit. The `[instance]` table is an error, so
 * that a file that expects sessions on the hub fails.
 */
function parseHubOnlyInstance(tbl: Tbl, defaults: ConfigDefaults): InstanceSettings {
  refuseKeys(tbl, ["instance"], 'is not allowed when local_node = "none": the hub runs no sessions');
  const account = defaults.processAccount();
  const scope = account.name === "root" ? "system" : "user";
  const table = new Tbl({ scope }, "instance", tbl.problems, tbl.io);
  return new InstanceParser(table, {
    ...defaults,
    serviceUser: () => account.name,
    serviceHome: () => account.home,
  }).parse();
}

function parseInstance(tbl: Tbl, mode: Config["mode"], defaults: ConfigDefaults): InstanceSettings {
  if (mode === "hub" && tbl.v.local_node === "none") return parseHubOnlyInstance(tbl, defaults);
  return new InstanceParser(tbl.tableOrEmpty("instance"), defaults).parse();
}

export function parseConfig(raw: unknown, io: ConfigIo, opts: ParseOptions): Config {
  const { defaults } = opts;
  if (!isObject(raw)) throw new ConfigError(["config must be a TOML table"]);
  const tbl = new Tbl(raw, "", [], io);
  const general = parseGeneral(tbl, defaults);
  const instance = parseInstance(tbl, general.mode, defaults);
  const sections = general.mode === "node" ? parseNodeSettings(tbl, defaults) : parseHubSettings(tbl);
  tbl.finish();
  if (tbl.problems.length) throw new ConfigError(tbl.problems);
  return { ...general, ...instance, ...sections };
}
