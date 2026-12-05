// `GET /process-trees/events`: the browser stream of the process tree of one session. Each event is a `tree` event.
import type { Context } from "hono";
import type { SSEStreamingApi } from "hono/streaming";
import { HOST_ID_RE, LOCAL_HOST } from "../../../shared/hostid";
import { realTimers } from "../../../shared/PollSource";
import type { Timers } from "../../../shared/PollSource";
import { sseResponse } from "../../../shared/sse";
import type { ProcessTreeHub, TreeKey } from "../../ProcessTreeHub";
import { SESSION_ID } from "../../transcript";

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

/** One open stream: the updates of the tree and a keepalive, until the browser leaves. */
async function serveTree(stream: SSEStreamingApi, key: TreeKey, options: ProcessTreeRouteOptions): Promise<void> {
  const { trees, keepaliveMs = 15_000, timers = realTimers } = options;
  let timer: unknown;

  let release = () => {};

  let closed = false;

  // One close for the abort and for the end of the handler.
  const close = () => {
    if (closed) return;
    closed = true;
    timers.clearTimeout(timer);
    release();
  };

  // Register the abort before any await, so that an early abort still runs close().
  const done = new Promise<void>((resolve) => {
    stream.onAbort(() => {
      close();
      resolve();
    });
  });

  const keepalive = () => {
    timer = timers.setTimeout(() => {
      void stream.write(": keepalive\n\n").catch(() => {});
      keepalive();
    }, keepaliveMs);
  };

  try {
    keepalive();
    release = trees.watch(key, (update) => {
      void stream.writeSSE({ event: "tree", data: JSON.stringify(update) }).catch(() => {});
    });
    await done;
  } finally {
    close();
  }
}

export function processTreeRoute(options: ProcessTreeRouteOptions) {
  return (context: Context) => {
    const key = keyOf(context);
    const error = badIdOf(key);
    if (error) return context.json({ error }, 400);
    if (key.host !== LOCAL_HOST && !options.hosts.get(key.host)) return context.json({ error: "unknown host" }, 404);

    return sseResponse(context, (stream) => serveTree(stream, key, options));
  };
}
