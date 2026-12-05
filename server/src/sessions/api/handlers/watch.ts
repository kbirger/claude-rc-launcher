// `POST /sessions/watch` of a node: the heartbeat of a hub that watches the sessions of this node.
import type { Context } from "hono";

export function watchSessionsRoute(watch: { beat(): void }) {
  return (context: Context) => {
    watch.beat();

    return context.body(null, 204);
  };
}
