import type { Context } from "hono";
import { userOf } from "../../user";
import type { UserAuthStrategy } from "../../user";

/** `GET /me` of the browser API: the user, the logout address of the login strategy when it has one, and `noLogin`. */
export function browserMeRoute({ logoutUrl, noLogin }: Pick<UserAuthStrategy, "logoutUrl" | "noLogin">) {
  return (context: Context) =>
    context.json({ ...userOf(context), ...(logoutUrl ? { logoutUrl } : {}), ...(noLogin ? { noLogin } : {}) });
}

/** `GET /me` of the CLI API: the user. */
export function cliMeRoute() {
  return (context: Context) => context.json({ ...userOf(context) });
}
