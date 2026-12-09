import type { MiddlewareHandler } from "hono";
import { isPwaFile } from "../../static";

/**
 * The login in front of the web pages. The files of the installed app pass without it, because behind the login they
 * would redirect to the login page and break the install.
 */
export function pageGuard(login: MiddlewareHandler): MiddlewareHandler {
  return (context, next) => (isPwaFile(new URL(context.req.url).pathname) ? next() : login(context, next));
}
