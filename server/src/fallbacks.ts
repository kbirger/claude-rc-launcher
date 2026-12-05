// The handlers that belong to no feature: the health check, the unknown path and the error answer.
import type { Context } from "hono";
import { HttpError } from "./shared/HttpError";
import { PathError } from "./shared/paths";
import { isObject } from "./shared/requests";

export const healthz = (context: Context) => context.json({ ok: true });

export const notFound = (context: Context) => context.json({ error: "not found" }, 404);

export function onError(err: Error, context: Context) {
  if (err instanceof HttpError || err instanceof PathError) {
    const extra = err instanceof HttpError ? err.extra : undefined;

    return context.json({ ...(isObject(extra) ? extra : {}), error: err.message }, err.status as 400);
  }

  console.error(err);

  return context.json({ error: "internal error" }, 500);
}
