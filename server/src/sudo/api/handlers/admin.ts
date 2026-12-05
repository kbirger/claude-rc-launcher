import type { MiddlewareHandler } from "hono";
import { userOf } from "../../../auth";
import { atLeast } from "../../../roles";

/** For a page that a person opens in a browser: a visitor below the admin role gets a short page, not a JSON error. */
export const adminOnlyPage: MiddlewareHandler = async (context, next) => {
  const role = userOf(context)?.role ?? "read";
  if (role === "none" || !atLeast(role, "admin")) return context.html("<p>This page needs the admin role.</p>", 403);
  await next();
  return undefined;
};
