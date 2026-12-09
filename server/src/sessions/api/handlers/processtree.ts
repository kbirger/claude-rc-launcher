// `GET /process-trees/events`: the browser stream of the process tree of one session. Each event is a `tree` event.
import type { Context } from "hono";
import { map } from "rxjs";
import type { Observable } from "rxjs";
import { HOST_ID_RE, LOCAL_HOST } from "../../../shared/hostid";
import { SseEdge } from "../../../shared/SseEdge";
import type { SseMessage } from "../../../shared/SseEdge";
import type { Timers } from "../../../shared/timers";
import { TimersScheduler, systemScheduler } from "../../../shared/TimersScheduler";
import type { ProcessTreeHub, TreeKey } from "../../ProcessTreeHub";
import { SESSION_ID } from "../../transcript";
import type { ProcessTreeStreamEvents } from "#contracts/processTrees";
import type { StreamMessage } from "#contracts/stream";

const INSTANCE_ID = /^[0-9a-f]{12}$/;

export interface ProcessTreeRouteOptions {
  trees: Pick<ProcessTreeHub, "watch">;
  hosts: { get(id: string): unknown };
  keepaliveMs?: number;
  timers?: Timers;
}

/** The key of the query. A missing id is empty, which no id rule takes. */
function keyOf(context: Context): TreeKey {
  const { host = "", instance = "", session = "" } = context.req.query();
  return { host, instance, session };
}

/** Why the query is refused, or `undefined` when its three ids are well formed. */
function badIdOf({ host, instance, session }: TreeKey): string | undefined {
  if (!HOST_ID_RE.test(host)) return "invalid host id";
  if (!INSTANCE_ID.test(instance)) return "invalid instance id";
  return SESSION_ID.test(session) ? undefined : "invalid session id";
}

/** The updates of the tree of one key, each as a `tree` message. The end of the subscription releases the watch. */
function treeSource(trees: ProcessTreeRouteOptions["trees"], key: TreeKey): Observable<SseMessage> {
  return trees
    .watch(key)
    .pipe(map((update): StreamMessage<ProcessTreeStreamEvents> => ({ event: "tree", data: update })));
}

export function processTreeRoute(options: ProcessTreeRouteOptions) {
  const { trees, keepaliveMs, timers } = options;
  const edge = new SseEdge({ keepaliveMs, scheduler: timers ? new TimersScheduler(timers) : systemScheduler });

  return (context: Context) => {
    const key = keyOf(context);
    const error = badIdOf(key);
    if (error) return context.json({ error }, 400);
    if (key.host !== LOCAL_HOST && !options.hosts.get(key.host)) return context.json({ error: "unknown host" }, 404);

    return edge.respond(context, treeSource(trees, key));
  };
}
