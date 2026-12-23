import type { Context, Hono, MiddlewareHandler } from "hono";
import { resolveRole, resolveRunAs } from "../roles";
import type { RoleSettings, RoleValue } from "../roles";
import type { AppSessionAuth } from "./AppSessionAuth";
import type { BrowserStep } from "./BrowserStep";

export interface User {
  sub: string;
  name: string;
  email?: string;
  username?: string;
  role?: RoleValue;
  /** The accounts that the person may run sessions as, from `user_auth.run_as_claim`. Missing when that is unset. */
  runAs?: string[];
}

/** The user that the login middleware stored for this request. */
export const userOf = (context: Context): User | undefined => context.get("user" as never) as User | undefined;

/** The name of the caller in an audit line or a record: the username, else the subject, else `unknown`. */
export const userNameOf = (context: Context): string => {
  const user = userOf(context);
  return user?.username ?? user?.sub ?? "unknown";
};

/** How the hub authenticates browsers. `middleware` sets `user` or responds 401/403. */
export interface UserAuthStrategy {
  routes?: Hono;
  middleware: MiddlewareHandler;
  logoutUrl?: string;
  /** Nobody logs in (`trusted-network`), so the web page shows no log out. */
  noLogin?: true;
  /** The sessions of the Android app (OIDC mode), which the CLI API also accepts. */
  appSessions?: AppSessionAuth;
  /** The browser-tab steps of the Android app (OIDC mode). */
  browserSteps?: BrowserStep;
}

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The IdP says that it did not verify this address. A missing claim is trusted, as before. */
const emailUnverified = (claims: Record<string, unknown>) =>
  claims.email_verified === false || claims.email_verified === "false";

/** The name to show: the `name` claim, else the username, else the email, else the subject. */
const displayName = (name: string | undefined, username: string | undefined, email: string | undefined, sub: string) =>
  name ?? username ?? email ?? sub;

/**
 * An email that the IdP marks as unverified is dropped here, so that no caller can match on it. The user then
 * matches `allowed_users` only by username. Every login mode (oidc, proxy-jwt, CLI bearer) reads claims through here.
 */
export function userFromClaims(claims: Record<string, unknown>, roles?: RoleSettings): User | null {
  const sub = str(claims.sub);
  if (!sub) return null;
  const email = emailUnverified(claims) ? undefined : str(claims.email);
  const username = str(claims.preferred_username);
  const user: User = { sub, name: displayName(str(claims.name), username, email, sub) };
  if (email) user.email = email;
  if (username) user.username = username;
  if (roles) addAccess(user, claims, roles);
  return user;
}

/** Adds the role and, when `run_as_claim` is set, the run-as list from the claims. */
function addAccess(user: User, claims: Record<string, unknown>, roles: RoleSettings): void {
  user.role = resolveRole(claims, roles);
  const runAs = resolveRunAs(claims, roles);
  if (runAs) user.runAs = runAs;
}

/** `undefined` allows everyone; otherwise the username or email must equal an entry exactly. */
export function isAllowed(user: User, allowed: string[] | undefined): boolean {
  if (allowed === undefined) return true;
  return allowed.some((item) => item === user.username || item === user.email);
}

/**
 * The checks on verified claims that each token login makes, in this order: they name a user (401), the user is in
 * `allowed_users` (403), and the role is not `none` (403). Returns the user, or the response that refuses the request.
 */
export function admitClaims(
  context: Context,
  claims: Record<string, unknown>,
  access: { roles?: RoleSettings; allowedUsers?: string[] },
): User | Response {
  const user = userFromClaims(claims, access.roles);
  if (!user) return context.json({ error: "unauthenticated" }, 401);
  if (!isAllowed(user, access.allowedUsers)) return context.json({ error: "user is not allowed" }, 403);
  if (user.role === "none") return context.json({ error: "access refused" }, 403);
  return user;
}
