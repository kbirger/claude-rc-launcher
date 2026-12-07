import type { Context } from "hono";
import type { HubEventsService } from "../../HubEventsService";

/**
 * `GET /events` of the hub: the stream of `HubEventsService`. Without a service (no update record) the answer is 501.
 * The browser route and the CLI route use the same handler.
 */
export function hubEventsRoute(service: HubEventsService | undefined) {
  return (context: Context): Response => {
    if (!service) return context.json({ error: "update record not available" }, 501);
    return service.respond(context);
  };
}
