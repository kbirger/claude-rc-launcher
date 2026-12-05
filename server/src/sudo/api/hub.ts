import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { denyRequest, listRequests, openRequest, signInCallback } from "./handlers/hub";
import type { SudoPageVariables, SudoVariables } from "./handlers/hub";

// The routes of sudo approval on the hub. They only parse a request, call the service and map the result.
// - `sudoApi` is mounted at `/sudo` of the browser API and of the CLI API: `GET /requests` lists the pending requests
//   (no verifier, and the nonce only inside the `link` that Open uses, never shown as text) and
//   `POST /requests/:id/deny` refuses one. Both need the admin role (`roles.ts`).
// - `sudoPages` is mounted at `/sudo` of the app root. `GET /callback` is where authentik sends the browser back. It has
//   no hub login, like `/auth`: the state of the request is the proof. It redirects to Access requests with a result code. `GET /open/:id` is the target of the push. It
//   needs the hub login and the admin role, and redirects to the authentik link of the request.
// Without a service (a hub with no sudo wiring) the list is empty and the other routes answer 404.

export interface SudoApiOptions {
  service?: SudoVariables["sudoService"];
  user: SudoVariables["sudoUser"];
}

export interface SudoPagesOptions {
  service?: SudoPageVariables["sudoPageService"];
  /** The hub login, then the admin check, in this order. They guard `/open/:id` only. */
  guards: [MiddlewareHandler, MiddlewareHandler];
}

export function sudoApi(options: SudoApiOptions): Hono<{ Variables: SudoVariables }> {
  const app = new Hono<{ Variables: SudoVariables }>();

  app.use("*", async (context, next) => {
    context.set("sudoService", options.service);
    context.set("sudoUser", options.user);
    await next();
  });
  app.get("/requests", listRequests);
  app.post("/requests/:id/deny", denyRequest);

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
