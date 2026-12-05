import type { Context, Hono, MiddlewareHandler } from "hono";
import { resolveRole } from "../roles";
import type { RoleSettings, RoleValue } from "../roles";

export interface User {
  sub: string;
  name: string;
  email?: string;
  username?: string;
  role?: RoleValue;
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
}

const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The IdP says that it did not verify this address. A missing claim is trusted, as before. */
const emailUnverified = (claims: Record<string, unknown>) =>
  claims.email_verified === false || claims.email_verified === "false";

/**
 * An email that the IdP marks as unverified is dropped here, so that no caller can match on it. The user then
 * matches `allowed_users` only by username. Every login mode (oidc, proxy-jwt, CLI bearer) reads claims through here.
 */
export function userFromClaims(claims: Record<string, unknown>, roles?: RoleSettings): User | null {
  const sub = str(claims.sub);
  if (!sub) return null;
  const email = emailUnverified(claims) ? undefined : str(claims.email);
  const username = str(claims.preferred_username);
  const user: User = { sub, name: str(claims.name) ?? username ?? email ?? sub };
  if (email) user.email = email;
  if (username) user.username = username;
  if (roles) user.role = resolveRole(claims, roles);
  return user;
}

/** `undefined` allows everyone; otherwise the username or email must equal an entry exactly. */
export function isAllowed(user: User, allowed: string[] | undefined): boolean {
  if (allowed === undefined) return true;
  return allowed.some((item) => item === user.username || item === user.email);
}
