/*
 * The hub list of all sessions: `GET /api/sessions`. It answers from the hub store (SessionsStore.ts), which the hub's own
 * index and the node streams keep up to date. It calls no node and has no time limit. The hub does not sort.
 */
import { Hono } from "hono";
import { allSessions } from "./handlers/all";
import type { AllSessionsVariables } from "./handlers/all";

export function allSessionsApi(options: {
  store: AllSessionsVariables["allSessionsStore"];
}): Hono<{ Variables: AllSessionsVariables }> {
  const app = new Hono<{ Variables: AllSessionsVariables }>();
  app.use("*", async (context, next) => {
    context.set("allSessionsStore", options.store);
    await next();
  });
  app.get("/", allSessions);

  return app;
}
