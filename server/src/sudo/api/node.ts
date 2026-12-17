import { Hono } from "hono";
import type { SudoNodeOptions } from "../node/types";
import { refuseRequest, setLink, setTicket } from "./handlers/node";
import type { SudoNodeVariables } from "./handlers/node";
import { applyDevices, getSigners } from "./handlers/nodeDevices";
import type { SudoSignersVariables } from "./handlers/nodeDevices";

// The routes of a node for sudo requests. The node CLI asks with the control socket and the node tells the hub with a
// `sudo.request` event. The hub answers with these routes: the link to sign in, then the ID token, or a refusal.

type Variables = SudoNodeVariables & SudoSignersVariables;

export function sudoNodeApi(options: SudoNodeOptions): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();

  app.use("*", async (context, next) => {
    context.set("sudoBroker", options.broker);
    context.set("sudoSigners", options.signers);
    await next();
  });
  app.post("/requests/:id/link", setLink);
  app.post("/requests/:id/ticket", setTicket);
  app.post("/requests/:id/reject", refuseRequest);
  app.get("/signers", getSigners);
  app.post("/devices/apply", applyDevices);

  return app;
}
