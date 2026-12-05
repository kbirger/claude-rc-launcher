import { Hono } from "hono";
import type { SudoNodeOptions } from "../node/types";
import { refuseRequest, setLink, setTicket } from "./handlers/node";
import type { SudoNodeVariables } from "./handlers/node";

// The routes of a node for sudo requests. The node CLI asks with the control socket and the node tells the hub with a
// `sudo.request` event. The hub answers with these routes: the link to sign in, then the ID token, or a refusal.

export function sudoNodeApi(options: SudoNodeOptions): Hono<{ Variables: SudoNodeVariables }> {
  const app = new Hono<{ Variables: SudoNodeVariables }>();

  app.use("*", async (context, next) => {
    context.set("sudoBroker", options.broker);
    await next();
  });
  app.post("/requests/:id/link", setLink);
  app.post("/requests/:id/ticket", setTicket);
  app.post("/requests/:id/reject", refuseRequest);

  return app;
}
