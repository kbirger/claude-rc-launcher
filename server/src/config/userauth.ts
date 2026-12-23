import { DEFAULT_ROLES, isRole, isRoleValue } from "../roles";
import type { RoleSettings, RoleValue } from "../roles";
import { netWithin, validPeer } from "../shared/ipnet";
import { checkUrl } from "./checkurl";
import type { OidcUserAuth, ProxyJwtUserAuth, UserAuthSettings } from "./parse";
import type { Tbl } from "./Tbl";

type UserAuth = UserAuthSettings;

/** What both modes read before they look at their own keys. */
interface SharedSettings {
  roles: RoleSettings;
  allowedUsers: string[] | undefined;
}

type ModeParser = (userAuth: Tbl, shared: SharedSettings) => OidcUserAuth | ProxyJwtUserAuth;

const DEFAULT_SESSION_TTL_HOURS = 12;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MIN_SESSION_SECRET_LENGTH = 32;

/** `default_role`: the role of a user that the role claim does not name. */
function readDefaultRole(ua: Tbl): RoleSettings["defaultRole"] {
  const value = ua.str("default_role");
  if (value === undefined) return DEFAULT_ROLES.defaultRole;
  if (isRole(value)) return value;
  ua.problems.push(`user_auth.default_role must be "read", "write" or "admin" (got ${JSON.stringify(value)})`);
  return DEFAULT_ROLES.defaultRole;
}

/** `role_scope`: an empty string turns the extra scope off, so this key reads the raw value. */
function readRoleScope(ua: Tbl): RoleSettings["scope"] {
  if (!ua.has("role_scope")) return DEFAULT_ROLES.scope;
  const value = ua.v.role_scope;
  ua.skip("role_scope");

  if (typeof value !== "string") {
    ua.problems.push("user_auth.role_scope must be a string");
    return DEFAULT_ROLES.scope;
  }

  return value === "" ? undefined : value;
}

/** `[role_map]`: the role for each value of the role claim. */
function readRoleMap(ua: Tbl): Record<string, RoleValue> {
  const map: Record<string, RoleValue> = {};
  const table = ua.table("role_map");
  if (!table) return map;

  for (const key of Object.keys(table.v)) {
    const value = table.str(key);
    if (value === undefined) continue;
    if (isRoleValue(value)) map[key] = value;
    else
      ua.problems.push(`${table.path(key)} must be "read", "write", "admin" or "none" (got ${JSON.stringify(value)})`);
  }

  return map;
}

/** Reads `role_claim`, `default_role`, `role_scope`, `[role_map]` and `run_as_claim` of `user_auth`, in this order. */
function parseRoles(ua: Tbl): RoleSettings {
  const claim = ua.str("role_claim") ?? DEFAULT_ROLES.claim;
  const defaultRole = readDefaultRole(ua);
  const scope = readRoleScope(ua);
  const map = readRoleMap(ua);
  const runAsClaim = ua.str("run_as_claim");
  return { claim, scope, defaultRole, map, ...(runAsClaim ? { runAsClaim } : {}) };
}

/** `session_ttl_hours`: a whole number of hours, at least 1. */
function parseSessionTtl(ua: Tbl): number {
  if (!ua.has("session_ttl_hours")) return DEFAULT_SESSION_TTL_HOURS;
  const value = ua.v.session_ttl_hours;
  ua.skip("session_ttl_hours");

  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    ua.problems.push("user_auth.session_ttl_hours must be a whole number of hours, at least 1");
    return DEFAULT_SESSION_TTL_HOURS;
  }

  return value;
}

/** Reports the keys that belong to another mode, and marks them as read so they are not reported twice. */
function refuseKeys(userAuth: Tbl, mode: string, keys: string[]): void {
  for (const key of keys)
    if (userAuth.has(key)) userAuth.problems.push(`user_auth.${key} is not allowed when user_auth.mode = "${mode}"`);
  userAuth.skip(...keys);
}

const OIDC_INSECURE_HINT =
  ", or when user_auth.oidc.allow_insecure = true is set; insecure: ID tokens are not signature-verified, so a network attacker can forge logins";

/** The `[user_auth.oidc]` client. A missing table is a problem and reads as empty values. */
function readOidcClient(userAuth: Tbl): OidcUserAuth["oidc"] {
  const table = userAuth.table("oidc");

  if (!table) {
    userAuth.problems.push('user_auth.oidc is required when user_auth.mode = "oidc"');
    return { issuer: "", clientId: "", clientSecret: "", allowInsecure: false };
  }

  const allowInsecure = table.bool("allow_insecure") ?? false;
  const issuer = table.str("issuer", { req: true }) ?? "";
  const clientId = table.str("client_id", { req: true }) ?? "";
  const clientSecret = table.file("client_secret_file", "secret", { req: true }) ?? "";
  if (issuer) checkUrl(table, "issuer", issuer, { allowInsecure, hint: OIDC_INSECURE_HINT });
  table.finish();
  return { issuer, clientId, clientSecret, allowInsecure };
}

function readSessionSecret(userAuth: Tbl): string {
  const secret = userAuth.file("session_secret_file", "secret", { req: true }) ?? "";

  if (secret && secret.length < MIN_SESSION_SECRET_LENGTH)
    userAuth.problems.push("user_auth.session_secret_file must contain at least 32 characters");
  return secret;
}

const parseOidcMode: ModeParser = (userAuth, shared) => {
  refuseKeys(userAuth, "oidc", ["proxy_jwt"]);
  const oidc = readOidcClient(userAuth);
  const sessionSecret = readSessionSecret(userAuth);
  const sessionTtlHours = parseSessionTtl(userAuth);

  return {
    mode: "oidc",
    oidc,
    sessionSecret,
    sessionTtlHours,
    roles: shared.roles,
    ...(shared.allowedUsers ? { allowedUsers: shared.allowedUsers } : {}),
  };
};

/** The `[user_auth.proxy_jwt]` keys that name the token and where its keys are. */
type ProxyJwtSettings = Pick<ProxyJwtUserAuth, "header" | "jwksUrl" | "issuer" | "audience" | "trustedPeers"> & {
  logoutUrl: string | undefined;
};

const NO_PROXY_JWT: ProxyJwtSettings = {
  header: "",
  jwksUrl: "",
  issuer: "",
  audience: "",
  trustedPeers: [],
  logoutUrl: undefined,
};

function readTrustedPeers(table: Tbl): string[] {
  const trustedPeers = table.strs("trusted_peers") ?? [];

  for (const trustedPeer of trustedPeers)
    if (!validPeer(trustedPeer))
      table.problems.push(`user_auth.proxy_jwt.trusted_peers entry is not an IP address or CIDR: ${trustedPeer}`);
  return trustedPeers;
}

function readHeaderName(table: Tbl): string {
  const header = table.str("header", { req: true }) ?? "";
  if (header && !HEADER_NAME_RE.test(header))
    table.problems.push("user_auth.proxy_jwt.header must be a valid HTTP header name");
  return header;
}

/** The `[user_auth.proxy_jwt]` table. A missing table is a problem and reads as empty values. */
function readProxyJwt(userAuth: Tbl): ProxyJwtSettings {
  const table = userAuth.table("proxy_jwt");

  if (!table) {
    userAuth.problems.push('user_auth.proxy_jwt is required when user_auth.mode = "proxy-jwt"');
    return NO_PROXY_JWT;
  }

  const header = readHeaderName(table);
  const jwksUrl = table.str("jwks_url", { req: true }) ?? "";
  if (jwksUrl) checkUrl(table, "jwks_url", jwksUrl);
  const issuer = table.str("issuer", { req: true }) ?? "";
  const audience = table.str("audience", { req: true }) ?? "";
  const trustedPeers = readTrustedPeers(table);
  const logoutUrl = table.str("logout_url");
  table.finish();
  return { header, jwksUrl, issuer, audience, trustedPeers, logoutUrl };
}

const parseProxyJwtMode: ModeParser = (userAuth, shared) => {
  refuseKeys(userAuth, "proxy-jwt", ["oidc", "session_secret_file", "session_ttl_hours"]);
  const { logoutUrl, ...settings } = readProxyJwt(userAuth);

  return {
    mode: "proxy-jwt",
    ...settings,
    roles: shared.roles,
    ...(logoutUrl ? { logoutUrl } : {}),
    ...(shared.allowedUsers ? { allowedUsers: shared.allowedUsers } : {}),
  };
};

const MODE_PARSERS = new Map<string, ModeParser>([
  ["oidc", parseOidcMode],
  ["proxy-jwt", parseProxyJwtMode],
]);

/** The `[user_auth]` table of a hub. Reports it as missing when it is not there. */
export function parseUserAuth(tbl: Tbl): UserAuth | undefined {
  const userAuth = tbl.table("user_auth");

  if (!userAuth) {
    tbl.problems.push("user_auth is required");
    return undefined;
  }

  const mode = userAuth.str("mode", { req: true });
  const parsed = mode === "trusted-network" ? parseTrustedNetworkMode(userAuth) : readLoginMode(userAuth, mode);
  userAuth.finish();
  return parsed;
}

/** A mode that logs a person in: it reads the roles and `allowed_users` before its own keys. */
function readLoginMode(userAuth: Tbl, mode: string | undefined): UserAuth | undefined {
  const allowedUsers = userAuth.strs("allowed_users", { nonEmpty: true });
  return readMode(userAuth, mode, { roles: parseRoles(userAuth), allowedUsers });
}

/** The addresses that `trusted_peers` may name: loopback, private (RFC 1918), Tailscale (CGNAT) and IPv6 unique local. */
export const NON_PUBLIC_RANGES = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "::1/128",
  "fc00::/7",
];

/** The default of `trusted_peers`: this machine and the Tailscale network. A LAN is trusted only when it is named. */
export const DEFAULT_TRUSTED_NETWORK = ["127.0.0.0/8", "::1", "100.64.0.0/10", "fd7a:115c:a1e0::/48"];

/** The keys of the login modes. Nobody logs in, so none of them can apply. */
const LOGIN_KEYS = [
  "allowed_users",
  "role_claim",
  "role_scope",
  "role_map",
  "default_role",
  "run_as_claim",
  "session_secret_file",
  "session_ttl_hours",
  "oidc",
  "proxy_jwt",
];

function readNetworkPeers(userAuth: Tbl): string[] {
  const peers = userAuth.strs("trusted_peers", { nonEmpty: true }) ?? DEFAULT_TRUSTED_NETWORK;

  for (const peer of peers) {
    if (!validPeer(peer)) userAuth.problems.push(`user_auth.trusted_peers entry is not an IP address or CIDR: ${peer}`);
    else if (!netWithin(peer, NON_PUBLIC_RANGES))
      userAuth.problems.push(
        `user_auth.trusted_peers entry ${peer} is not a loopback, private, Tailscale (100.64.0.0/10) or unique local (fc00::/7) range: a hub without login must not be open to the internet`,
      );
  }

  return peers;
}

/** `mode = "trusted-network"`: no login, and a request must come straight from a trusted address. */
function parseTrustedNetworkMode(userAuth: Tbl): UserAuth {
  refuseKeys(userAuth, "trusted-network", LOGIN_KEYS);
  return { mode: "trusted-network", trustedPeers: readNetworkPeers(userAuth) };
}

function readMode(userAuth: Tbl, mode: string | undefined, shared: SharedSettings): UserAuth | undefined {
  if (mode === undefined) return undefined;
  const parseMode = MODE_PARSERS.get(mode);
  if (parseMode) return parseMode(userAuth, shared);
  userAuth.problems.push(
    `user_auth.mode must be "oidc", "proxy-jwt" or "trusted-network" (got ${JSON.stringify(mode)})`,
  );
  userAuth.skip("oidc", "session_secret_file", "proxy_jwt");
  return undefined;
}
