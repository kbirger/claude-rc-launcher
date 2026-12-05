import type { Context } from "hono";
import { userOf } from "../../user";

/** `GET /me` of the browser API: the user, and the logout address of the login strategy when it has one. */
export function browserMeRoute(logoutUrl: string | undefined) {
  return (context: Context) => context.json({ ...userOf(context), ...(logoutUrl ? { logoutUrl } : {}) });
}

/** `GET /me` of the CLI API: the user. */
export function cliMeRoute() {
  return (context: Context) => context.json({ ...userOf(context) });
}
