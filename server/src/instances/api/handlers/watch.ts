// The heartbeat of a hub that watches the instance list of this node: `POST /instance-watch`.
import type { Context } from "hono";

export function watchInstancesRoute(feed: { beat(): void }) {
  return (context: Context) => {
    feed.beat();
    return context.body(null, 204);
  };
}
