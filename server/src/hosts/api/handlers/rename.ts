import type { MiddlewareHandler } from "hono";
import { userOf } from "../../../auth";
import type { HostRegistry } from "../../HostRegistry";
import { renameHandler } from "./admin";

/** The rename of the browser API. It runs the rename of the host registry, then writes the audit line of the caller. */
export function auditedRename(registry: HostRegistry): MiddlewareHandler {
  return async (context, next) => {
    await renameHandler(registry)(context, next);
    const user = userOf(context);
    console.log(
      `audit user=${user?.username ?? user?.sub ?? "unknown"} role=${user?.role ?? "read"} host=${context.req.param("id")} PATCH ${new URL(context.req.url).pathname} ${context.res.status}`,
    );
  };
}
