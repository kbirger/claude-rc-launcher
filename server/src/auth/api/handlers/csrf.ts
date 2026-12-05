import type { MiddlewareHandler } from "hono";
import type { Config } from "../../../config";

/** A write of the browser or the CLI must send JSON, and a given origin must be the public one. */
export function csrf(cfg: Config): MiddlewareHandler {
  let allowed: string;

  try {
    allowed = new URL(cfg.publicUrl).origin;
  } catch {
    allowed = cfg.publicUrl;
  }

  return async (context, next) => {
    if (context.req.method === "GET" || context.req.method === "HEAD" || context.req.method === "OPTIONS")
      return next();
    const media = (context.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (media !== "application/json") return context.json({ error: "content-type must be application/json" }, 415);
    const origin = context.req.header("origin");
    if (origin !== undefined && origin !== allowed) return context.json({ error: "forbidden origin" }, 403);

    return next();
  };
}
