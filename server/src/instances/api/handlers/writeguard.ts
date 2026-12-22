import type { MiddlewareHandler } from "hono";
import type { InstanceWriteGuard } from "../../InstanceWriteGuard";

const READ_METHODS = new Set(["GET", "HEAD"]);

/** Checks every write under `/instances/:id` against the run-as policy, before its route runs. Reads pass. */
export function guardInstanceWrites(guard: Pick<InstanceWriteGuard, "checkWrite">): MiddlewareHandler {
  return async (context, next) => {
    const id = context.req.param("id");
    if (id !== undefined && !READ_METHODS.has(context.req.method)) await guard.checkWrite(id);
    await next();
  };
}
