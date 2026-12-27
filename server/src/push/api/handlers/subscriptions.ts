import type { Context, Handler, MiddlewareHandler } from "hono";
import type { User } from "../../../auth";
import { isRole, logToken } from "../../../roles";
import { HttpError } from "../../../shared/HttpError";
import { isObject, readObject } from "../../../shared/requests";
import { PushValidationError } from "../../PushService";
import type { PushOwner, PushService, PushSubscriptionJson } from "../../PushService";

/** What the router puts on the context for these handlers. */
export interface PushVariables {
  pushService: Pick<PushService, "publicKey" | "subscribe" | "unsubscribe" | "sendTest">;
  /** The name of the user of the request. */
  pushUser: (context: Context) => string;
  /** Where the audit lines go. */
  pushAudit: (line: string) => void;
}

type Route = Handler<{ Variables: PushVariables }>;

// Any user can register devices, and a file of subscriptions that grows too big is ignored at the next start. These
// limits keep the share of one user small. A real key has 87 or 22 characters, and a real endpoint a few hundred.
const MAX_ENDPOINT = 2048;
const MAX_KEY = 256;
/** Printable ASCII without spaces, which is all that a URL and a base64url key need. */
const PLAIN_TEXT = /^[\x21-\x7e]+$/;
/** The methods that change nothing. They get no audit line. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const field = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || !value) throw new HttpError(400, `${name} is required`);
  if (value.length > max || !PLAIN_TEXT.test(value)) throw new HttpError(400, `${name} is not valid`);

  return value;
};

/** The user of the request, with the role of this login. A login with no role acts as `read`, as in `enforceRoles`. */
const ownerOf = (context: Context<{ Variables: PushVariables }>): PushOwner => {
  const role = (context.get("user" as never) as User | undefined)?.role;
  return { id: context.var.pushUser(context), role: isRole(role) ? role : "read" };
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
    endpoint: field(body.endpoint, "endpoint", MAX_ENDPOINT),
    keys: { p256dh: field(keys.p256dh, "keys.p256dh", MAX_KEY), auth: field(keys.auth, "keys.auth", MAX_KEY) },
  };

  try {
    await context.var.pushService.subscribe(ownerOf(context), sub);
  } catch (error) {
    if (error instanceof PushValidationError) throw new HttpError(400, error.message);
    throw new HttpError(500, "the subscription could not be saved");
  }

  return context.body(null, 204);
};

export const unsubscribe: Route = async (context) => {
  const body = await readObject(context);
  const { pushService, pushUser } = context.var;
  const removed = await pushService.unsubscribe(pushUser(context), field(body.endpoint, "endpoint", MAX_ENDPOINT));
  if (!removed) throw new HttpError(404, "no such subscription");

  return context.body(null, 204);
};

/** Sends a test notification to the devices of the caller. The answer counts them: `{sent, failed}`. */
export const sendTest: Route = async (context) => {
  const { pushService, pushUser } = context.var;

  try {
    return context.json(await pushService.sendTest(pushUser(context)));
  } catch {
    throw new HttpError(500, "the test notification could not be sent");
  }
};
