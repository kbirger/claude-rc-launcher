import type { Context, Handler, MiddlewareHandler } from "hono";
import type { User } from "../../../auth";
import { logToken } from "../../../roles";
import { HttpError } from "../../../shared/HttpError";
import { isObject, readObject } from "../../../shared/requests";
import { PushValidationError } from "../../PushService";
import type { PushService, PushSubscriptionJson } from "../../PushService";

/** What the router puts on the context for these handlers. */
export interface PushVariables {
  pushService: Pick<PushService, "publicKey" | "subscribe" | "unsubscribe">;
  /** The name of the user of the request. */
  pushUser: (context: Context) => string;
  /** Where the audit lines go. */
  pushAudit: (line: string) => void;
}

type Route = Handler<{ Variables: PushVariables }>;

const MAX_TEXT = 4096;
/** The methods that change nothing. They get no audit line. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const field = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value || value.length > MAX_TEXT) throw new HttpError(400, `${name} is required`);

  return value;
};

export const auditPushWrites: MiddlewareHandler<{ Variables: PushVariables }> = async (context, next) => {
  await next();
  if (READ_METHODS.has(context.req.method)) return;
  const user = context.get("user" as never) as User | undefined;
  context.var.pushAudit(
    `audit user=${logToken(context.var.pushUser(context))} role=${user?.role ?? "read"} push ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
  );
};

export const pushKey: Route = async (context) => context.json({ key: await context.var.pushService.publicKey() });

export const subscribe: Route = async (context) => {
  const body = await readObject(context);
  const keys = body.keys;
  if (!isObject(keys)) throw new HttpError(400, "keys are required");
  const sub: PushSubscriptionJson = {
    endpoint: field(body.endpoint, "endpoint"),
    keys: { p256dh: field(keys.p256dh, "keys.p256dh"), auth: field(keys.auth, "keys.auth") },
  };

  try {
    await context.var.pushService.subscribe(context.var.pushUser(context), sub);
  } catch (error) {
    if (error instanceof PushValidationError) throw new HttpError(400, error.message);
    throw new HttpError(500, "the subscription could not be saved");
  }

  return context.body(null, 204);
};

export const unsubscribe: Route = async (context) => {
  const body = await readObject(context);
  const { pushService, pushUser } = context.var;
  const removed = await pushService.unsubscribe(pushUser(context), field(body.endpoint, "endpoint"));
  if (!removed) throw new HttpError(404, "no such subscription");

  return context.body(null, 204);
};
