import { Hono } from "hono";
import { auditPushWrites, pushKey, sendTest, subscribe, unsubscribe } from "./handlers/subscriptions";
import type { PushVariables } from "./handlers/subscriptions";

// The routes that register a device for push notifications, mounted at `/push` of the browser API and of the CLI API.
// `GET /key` gives the VAPID public key, `POST /subscribe` stores a device subscription of the caller and
// `POST /unsubscribe` removes one. `POST /test` sends a test notification to the devices of the caller. Every write writes one audit line with the user and the path only: never the
// endpoint or the keys. The minimum role of each route is in `roles.ts`.

export interface PushApiOptions {
  push: PushVariables["pushService"];
  user: PushVariables["pushUser"];
  /** Where the audit lines go. Default: the console. */
  audit?: PushVariables["pushAudit"];
}

const toConsole = (line: string): void => {
  console.log(line);
};

export function pushApi(options: PushApiOptions): Hono<{ Variables: PushVariables }> {
  const hono = new Hono<{ Variables: PushVariables }>();

  hono.use("*", async (context, next) => {
    context.set("pushService", options.push);
    context.set("pushUser", options.user);
    context.set("pushAudit", options.audit ?? toConsole);
    await next();
  });
  hono.use("*", auditPushWrites);
  hono.get("/key", pushKey);
  hono.post("/subscribe", subscribe);
  hono.post("/unsubscribe", unsubscribe);
  hono.post("/test", sendTest);

  return hono;
}
