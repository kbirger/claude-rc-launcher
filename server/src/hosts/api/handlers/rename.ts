import type { MiddlewareHandler } from "hono";
import type { HostRegistry } from "../../HostRegistry";
import { hostChangeLine, renameHandler } from "./admin";

/** The rename of the browser API. It runs the rename of the host registry, then writes the audit line of the caller. */
export function auditedRename(registry: HostRegistry): MiddlewareHandler {
  return async (context, next) => {
    await renameHandler(registry)(context, next);
    console.log(hostChangeLine(context, context.req.param("id"), "PATCH"));
  };
}
