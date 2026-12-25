import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { addDevice, catchUpDevice, changeTicket, denyChange, listDevices, removeDevice } from "./handlers/devices";
import type { SudoDevicesVariables } from "./handlers/devices";
import { denyRequest, deviceTicket, listRequests, openRequest, signInCallback } from "./handlers/hub";
import type { SudoPageVariables, SudoVariables } from "./handlers/hub";

// The routes of sudo approval on the hub. They only parse a request, call the service and map the result.
// - `sudoApi` is mounted at `/sudo` of the browser API and of the CLI API: `GET /requests` lists the pending requests
//   (no verifier; `nonce` is the canonical request that a device signs, which is no secret: the phone shows the
//   command, and the authentik link holds the same value; `deviceOnly` when the node takes only device tickets), `POST /requests/:id/deny` refuses one and `POST /requests/:id/device-ticket` carries
//   the ticket of a trusted device to the node. `/devices` holds the device changes: `GET /devices`,
//   `POST /devices` (begin an add), `DELETE /devices/:kid` (begin a removal), `POST /devices/:kid/catch-up` (add an
//   enrolled device to the nodes that miss it), and `POST /devices/changes/:id/
//   device-ticket` and `/deny`. They all need the admin role (`roles.ts`).
// - `sudoPages` is mounted at `/sudo` of the app root. `GET /callback` is where authentik sends the browser back. It has
//   no hub login, like `/auth`: the state of the request is the proof. It redirects to Access requests with a result code. `GET /open/:id` is the target of the push. It
//   needs the hub login and the admin role, and redirects to the authentik link of the request.
// Without a service (a hub with no sudo wiring) the list is empty and the other routes answer 404.

export interface SudoApiOptions {
  service?: SudoVariables["sudoService"];
  /** The device changes. Without them the `/devices` routes answer 404. */
  changes?: SudoDevicesVariables["sudoChanges"];
  user: SudoVariables["sudoUser"];
}

type SudoApiVariables = SudoVariables & SudoDevicesVariables;

export interface SudoPagesOptions {
  service?: SudoPageVariables["sudoPageService"];
  /** The hub login, then the admin check, in this order. They guard `/open/:id` only. */
  guards: [MiddlewareHandler, MiddlewareHandler];
}

export function sudoApi(options: SudoApiOptions): Hono<{ Variables: SudoApiVariables }> {
  const app = new Hono<{ Variables: SudoApiVariables }>();

  app.use("*", async (context, next) => {
    context.set("sudoService", options.service);
    context.set("sudoChanges", options.changes);
    context.set("sudoUser", options.user);
    await next();
  });
  app.get("/requests", listRequests);
  app.post("/requests/:id/deny", denyRequest);
  app.post("/requests/:id/device-ticket", deviceTicket);
  app.get("/devices", listDevices);
  app.post("/devices", addDevice);
  app.delete("/devices/:kid", removeDevice);
  app.post("/devices/:kid/catch-up", catchUpDevice);
  app.post("/devices/changes/:id/device-ticket", changeTicket);
  app.post("/devices/changes/:id/deny", denyChange);

  return app;
}

export function sudoPages(options: SudoPagesOptions): Hono<{ Variables: SudoPageVariables }> {
  const app = new Hono<{ Variables: SudoPageVariables }>();

  app.use("*", async (context, next) => {
    context.set("sudoPageService", options.service);
    await next();
  });
  app.get("/callback", signInCallback);
  app.get("/open/:id", ...options.guards, openRequest);

  return app;
}
