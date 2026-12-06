// `POST /process-watch` of a node: the heartbeat of a hub that watches the process tree of one session.
import type { Context } from "hono";
import type { ProcessWatches } from "../../ProcessWatches";
import { SESSION_ID } from "../../transcript";

const INSTANCE_ID = /^[0-9a-f]{12}$/;

const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

export function watchProcessesRoute(watches: Pick<ProcessWatches, "beat">) {
  return async (context: Context) => {
    const body: unknown = await context.req.json().catch(() => undefined);
    const { instance, session } = (body ?? {}) as { instance?: unknown; session?: unknown };
    if (!matches(instance, INSTANCE_ID)) return context.json({ error: "invalid instance id" }, 400);
    if (!matches(session, SESSION_ID)) return context.json({ error: "invalid session id" }, 400);
    if (watches.beat(instance, session) === "full") return context.json({ error: "too many process watches" }, 429);

    return context.body(null, 204);
  };
}
