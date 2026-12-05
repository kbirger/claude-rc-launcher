import type { MiddlewareHandler } from "hono";
import type { Config } from "../../../config";

/** The methods that change nothing, so they are not checked. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The media type of a `content-type` header, without its parameters. */
const mediaTypeOf = (header: string | undefined): string => (header ?? "").split(";")[0].trim().toLowerCase();

/** A write of the browser or the CLI must send JSON, and a given origin must be the public one. */
export function csrf(cfg: Config): MiddlewareHandler {
  let allowed: string;

  try {
    allowed = new URL(cfg.publicUrl).origin;
  } catch {
    allowed = cfg.publicUrl;
  }

  return async (context, next) => {
    if (SAFE_METHODS.has(context.req.method)) return next();
    if (mediaTypeOf(context.req.header("content-type")) !== "application/json")
      return context.json({ error: "content-type must be application/json" }, 415);
    const origin = context.req.header("origin");
    if (origin !== undefined && origin !== allowed) return context.json({ error: "forbidden origin" }, 403);

    return next();
  };
}
