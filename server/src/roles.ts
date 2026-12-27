import type { Context, MiddlewareHandler } from "hono";
import { AsyncLocalStorage } from "node:async_hooks";
import type { User } from "./auth";
import { hasOwn } from "./shared/requests";

/**
 * Roles of a hub user and the minimum role of each hub route. The identity provider sets the role through one claim
 * in the login token. The hub enforces it (see `enforceRoles`). See `docs/auth-architecture.md`.
 */

export type Role = "read" | "write" | "admin";
/** `none` is a claim value that refuses the person. It is never a role of a signed-in user. */
export type RoleValue = Role | "none";

export interface RoleSettings {
  /** Name of the claim that carries the role. */
  claim: string;
  /** Extra scope that the hub asks for, or `undefined` for none. */
  scope: string | undefined;
  /** Role of a user whose token has no role claim. */
  defaultRole: Role;
  /** Turns claim values of the identity provider into roles. */
  map: Record<string, RoleValue>;
  /**
   * Name of the claim with the accounts that the person may run sessions as (`user_auth.run_as_claim`). Unset: the hub
   * sends no list, and only the role rules and the node ceilings apply.
   */
  runAsClaim?: string;
}

export const DEFAULT_ROLES: RoleSettings = { claim: "clauderc_role", scope: "clauderc", defaultRole: "read", map: {} };

/** The role settings of a hub configuration. A hand-made configuration (a test) can leave them out. */
export const rolesFrom = (ua?: { roles?: RoleSettings }): RoleSettings => ua?.roles ?? DEFAULT_ROLES;

/**
 * The person that a request acts for. `sub` is the stable subject of the identity provider, `name` a readable name for
 * log lines, and `runAs` the accounts that the person may run sessions as (missing: no list was given).
 */
export interface Actor {
  sub: string;
  role: string;
  name?: string;
  runAs?: readonly string[];
}

/**
 * The person of the request in progress. On the hub, `enforceRoles` sets it and the hub proof carries it to a node. On a
 * node, the check of the hub proof sets it. Outside a request the store is empty.
 */
export const actStore = new AsyncLocalStorage<Actor>();

/** The person of the request in progress, or undefined outside a request and for a caller with a shared secret. */
export const currentActor = (): Actor | undefined => actStore.getStore();

/** A value for a log line: plain names stay as they are. Anything else is quoted and cut, so it cannot add a line or a field. */
export const logToken = (value: string): string =>
  /^[\w.@:-]{1,128}$/.test(value) ? value : JSON.stringify(value.slice(0, 128));

const RANK: Record<Role, number> = { read: 1, write: 2, admin: 3 };

export const isRole = (value: unknown): value is Role => value === "read" || value === "write" || value === "admin";
export const isRoleValue = (value: unknown): value is RoleValue => isRole(value) || value === "none";

export const atLeast = (have: Role, need: Role): boolean => RANK[have] >= RANK[need];

/**
 * The role from the claims. A missing claim, an empty value, or an empty list gives `defaultRole`. A value that is neither a role name nor `none`
 * gives `read`: a malformed claim never gives more than the lowest role. A list gives its highest role, and `none` wins
 * only when it is the only value that maps to something.
 */
export function resolveRole(claims: Record<string, unknown>, roleSettings: RoleSettings): RoleValue {
  // No value means no role information: the default role applies. An empty list is the same as a missing claim.
  const values = claimValues(claims[roleSettings.claim]);
  if (values.length === 0) return roleSettings.defaultRole;
  let best: Role | undefined;
  let none = false;

  for (const value of values) {
    const mapped = mappedValue(value, roleSettings.map);
    if (mapped === "none") none = true;
    else if (isRole(mapped)) best = higherRole(best, mapped);
  }

  if (best !== undefined) return best;
  return none ? "none" : "read";
}

/** At most this many accounts of the run-as claim are kept, each at most `RUN_AS_NAME_MAX` characters. */
export const RUN_AS_MAX = 32;
const RUN_AS_NAME_MAX = 64;

/**
 * The accounts of the run-as claim, or undefined when `runAsClaim` is not set. A missing claim gives an empty list: the
 * person can then use only each node's service user. A value that is not a short text is dropped, and the list is cut
 * at `RUN_AS_MAX` entries. Dropping only ever allows less.
 */
export function resolveRunAs(claims: Record<string, unknown>, roleSettings: RoleSettings): string[] | undefined {
  if (!roleSettings.runAsClaim) return undefined;
  const names = claimValues(claims[roleSettings.runAsClaim]).filter(
    (value): value is string => typeof value === "string" && value.length <= RUN_AS_NAME_MAX,
  );
  return [...new Set(names)].slice(0, RUN_AS_MAX);
}

/** The values of a claim that say something. A claim can be one value or a list. A missing value and an empty text say nothing. */
const claimValues = (raw: unknown): unknown[] =>
  (Array.isArray(raw) ? raw : [raw]).filter((value) => value !== undefined && value !== null && value !== "");

/** What the map makes of one claim value: the mapped role, or the value itself. A value that is not a text means nothing. */
function mappedValue(value: unknown, map: RoleSettings["map"]): unknown {
  if (typeof value !== "string") return undefined;
  return hasOwn(map, value) ? map[value] : value;
}

const higherRole = (best: Role | undefined, candidate: Role): Role =>
  best === undefined || RANK[candidate] > RANK[best] ? candidate : best;

interface Rule {
  method: string;
  pattern: string;
  role: Role;
  user?: true;
}

const rows = (role: Role, method: string, patterns: string[], user?: true): Rule[] =>
  patterns.map((pattern) => ({ method, pattern, role, ...(user ? { user } : {}) }));

const SESSION = "/hosts/:host/instances/:id/sessions/:sid";

/**
 * The minimum role of every hub route. The paths are relative to the `/api` or `/cli/api` mount. The first match wins.
 * A test walks the route table of the hub and fails for a route that no row matches.
 */
const RULES: Rule[] = [
  // admin: nodes, updates and the GitHub login
  ...rows("admin", "POST", ["/hosts", "/hosts/probe", "/hosts/:host/update", "/hosts/:host/github/login"]),
  ...rows("admin", "DELETE", ["/hosts/:host"]),
  ...rows("admin", "GET", ["/hosts/:host/github/login/:id"]),
  // write: instances, folders, clones, permission rules and the name of a node
  ...rows("write", "PATCH", ["/hosts/:host", "/hosts/:host/instances/:id"]),
  ...rows("write", "POST", ["/hosts/:host/instances", "/hosts/:host/fs/mkdir", "/hosts/:host/clone"], true),
  ...rows("write", "POST", [
    "/hosts/:host/instances/:id/pause",
    "/hosts/:host/instances/:id/resume",
    "/hosts/:host/instances/:id/restart",
    "/hosts/:host/instances/:id/permissions/rules",
    `${SESSION}/permissions/rules`,
    `${SESSION}/background`,
    `${SESSION}/stop`,
  ]),
  ...rows("write", "DELETE", [
    "/hosts/:host/instances/:id",
    "/hosts/:host/instances/:id/permissions/rules",
    `${SESSION}/permissions/rules`,
  ]),
  ...rows("write", "GET", ["/hosts/:host/github/repos"], true),
  // SSH delegation: a write user lists targets and grants. Everything else needs admin (setup, targets, keys, unlocks, grants).
  ...rows("write", "GET", ["/ssh/status", "/ssh/targets", "/ssh/grants"]),
  ...rows("admin", "GET", [
    "/ssh/targets/:id",
    "/ssh/targets/:id/salt",
    "/ssh/unlock",
    "/ssh/targets/:id/provision",
    "/ssh/targets/:id/provisioner-install",
  ]),
  ...rows("admin", "POST", [
    "/ssh/setup",
    "/ssh/recovery/begin",
    "/ssh/unlock/slots/begin",
    "/ssh/unlock/slots",
    "/ssh/unlock/slots/pending",
    "/ssh/unlock/slots/:id/confirm",
    "/ssh/unlock/rotate",
    "/ssh/unlock/migrate",
    "/ssh/targets/:id/rewrap",
    "/ssh/targets",
    "/ssh/targets/:id/key",
    "/ssh/targets/:id/provisioner-key",
    "/ssh/targets/:id/provisioner-installed",
    "/ssh/targets/:id/reinstall",
    "/ssh/targets/:id/scan",
    "/ssh/targets/:id/pin",
    "/ssh/targets/:id/pin-managed",
    "/ssh/targets/:id/authorize",
    "/ssh/targets/:id/test",
    "/ssh/grants/:id/approve",
    "/ssh/grants/:id/deny",
    "/ssh/grants/:id/revoke",
  ]),
  ...rows("admin", "PUT", ["/ssh/nodes/:host"]),
  ...rows("admin", "PATCH", ["/ssh/targets/:id"]),
  ...rows("admin", "DELETE", ["/ssh/targets/:id", "/ssh/targets/:id/provisioner-key", "/ssh/unlock/slots/:id"]),
  // Sudo approval: listing and refusing the pending requests is for admins, who approve them.
  ...rows("admin", "GET", ["/sudo/requests", "/sudo/devices"]),
  ...rows("admin", "POST", [
    "/sudo/requests/:id/deny",
    "/sudo/requests/:id/device-ticket",
    "/sudo/devices",
    "/sudo/devices/:kid/catch-up",
    "/sudo/devices/changes/:id/device-ticket",
    "/sudo/devices/changes/:id/deny",
  ]),
  ...rows("admin", "DELETE", ["/sudo/devices/:kid"]),
  // Push notifications: any user can register a device. Each message names the role that gets it (`PushService.send`).
  ...rows("read", "GET", ["/push/key"]),
  ...rows("read", "POST", ["/push/subscribe", "/push/unsubscribe"]),
  // A test makes the hub call the stored endpoints and tells the caller the result. A user picks the endpoint, so a
  // user who is not an admin could probe other machines with it. Only admins get messages today anyway.
  ...rows("admin", "POST", ["/push/test"]),
  // read
  ...rows("read", "GET", ["/hosts/:host/fs"], true),
  ...rows("read", "GET", [
    "/me",
    "/latest",
    "/release-notes",
    "/updates",
    "/updates/history",
    "/events",
    "/node-enrollment",
    "/hosts",
    "/hosts/:host/node",
    "/hosts/:host/instances",
    "/hosts/:host/instance-settings",
    "/hosts/:host/instances/:id/logs",
    "/hosts/:host/instances/:id/permissions",
    "/hosts/:host/instances/:id/sessions",
    "/sessions",
    "/sessions/events",
    "/instances/events",
    "/process-trees/events",
    "/hosts/:host/sessions",
    "/hosts/:host/users",
    "/hosts/:host/clone/:id",
    ...["blocked", "changed", "download", "file", "files", "permissions", "touched"].map(
      (leaf) => `${SESSION}/${leaf}`,
    ),
  ]),
];

const compiled = RULES.map((rule) => ({ ...rule, re: new RegExp(`^${rule.pattern.replace(/:[a-z]+/g, "[^/]+")}$`) }));

const clean = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

function matchRule(method: string, path: string) {
  const effectiveMethod = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const cleanPath = clean(path);
  return compiled.find((rule) => rule.method === effectiveMethod && rule.re.test(cleanPath));
}

/** The minimum role of a route, or `undefined` for a route that has no row. */
export const requiredRole = (method: string, path: string): Role | undefined => matchRule(method, path)?.role;

/** True for a route whose request can name a `user` (a service user other than the default one). */
export const namesUser = (method: string, path: string): boolean => matchRule(method, path)?.user === true;

/** True when the request names a `user`: in the query of a GET, or in the JSON body of a write. A body that is not JSON does not. */
async function requestNamesUser(context: Context): Promise<boolean> {
  if (context.req.method === "GET" || context.req.method === "HEAD") return context.req.query("user") !== undefined;

  try {
    const body: unknown = await context.req.raw.clone().json();
    return (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>).user !== undefined
    );
  } catch {
    return false;
  }
}

/**
 * Refuses a request whose user has too low a role. `prefix` is the mount of the app (`/api` or `/cli/api`). A user with
 * no role acts as `read`. A route with no policy row needs admin. A request that names a `user` needs admin. Every refusal
 * writes one audit line with the user and the role. The host routes audit their own writes. Which accounts the person
 * may name is the node's check: the hub only carries the person's run-as list there.
 */
export function enforceRoles(prefix: string): MiddlewareHandler {
  return async (context, next) => {
    const user = context.get("user" as never) as User | undefined;
    const { role, who } = actorOf(user);
    const path = new URL(context.req.url).pathname;
    const error = await refusalOf(context, path.slice(prefix.length) || "/", role);

    if (error !== undefined) {
      console.log(`audit user=${who} role=${role} ${context.req.method} ${path} 403 refused (${error})`);
      return context.json({ error }, 403);
    }

    await actStore.run(actFor(user, role, who), () => next());
    return undefined;
  };
}

/** Who acts, and with what role. A request with no user, or a user with no role, acts as `read`. */
function actorOf(user: User | undefined): { role: RoleValue; who: string } {
  return { role: user?.role ?? "read", who: user?.username ?? user?.sub ?? "unknown" };
}

/** The person that the hub proof carries: the stable subject, a readable name, and the run-as list when the IdP gave one. */
function actFor(user: User | undefined, role: RoleValue, who: string): Actor {
  return { sub: user?.sub ?? who, role, name: who, ...(user?.runAs ? { runAs: user.runAs } : {}) };
}

/** Why a request is refused, or `undefined` when its user may make it. `sub` is the path below the mount. */
async function refusalOf(context: Context, sub: string, role: RoleValue): Promise<string | undefined> {
  if (role === "none") return "access refused";
  const need = requiredRole(context.req.method, sub) ?? "admin";
  if (!atLeast(role, need)) return `needs role ${need}`;
  const namesUserNow =
    !atLeast(role, "admin") && namesUser(context.req.method, sub) && (await requestNamesUser(context));
  return namesUserNow ? "needs role admin to name a user" : undefined;
}
