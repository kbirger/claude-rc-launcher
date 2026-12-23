import type { Context, MiddlewareHandler } from "hono";
import { logToken } from "../../../roles";

// The two middlewares that every write to a node goes through, after the login of the caller.

const isWrite = (method: string) => method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

/** The heartbeats of a hub. They change nothing, so they write no audit line. */
const WATCH_PATHS = new Set(["/api/sessions/watch", "/api/instance-watch", "/api/process-watch"]);

/** The caller that an earlier middleware stored for the audit line. */
const callerOf = (context: { get: (key: never) => unknown }): string => {
  const caller: unknown = context.get("caller" as never);
  return typeof caller === "string" ? caller : "unknown";
};

/** A write must send JSON. A read has no body, so it passes. */
export const requireJsonWrites: MiddlewareHandler = async (context, next) => {
  if (!isWrite(context.req.method)) return next();
  const media = (context.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (media !== "application/json") return context.json({ error: "content-type must be application/json" }, 415);
  await next();
  return undefined;
};

/** The hub heartbeat comes every 20 seconds from each hub and changes nothing that an audit needs. */
const needsAudit = (context: Context): boolean =>
  isWrite(context.req.method) && !(context.req.method === "POST" && WATCH_PATHS.has(new URL(context.req.url).pathname));

/** The text that names the user on whose behalf a hub called, when it calls for a user. */
function actPartOf(context: Context): string {
  const act = context.get("act" as never) as { actSub?: string; actRole?: string; actName?: string } | undefined;
  if (!act?.actSub) return "";
  return ` act=${actWho(act.actSub, act.actName)}/${logToken(act.actRole ?? "unknown")}`;
}

/** The person in an audit line: the readable name with the stable subject, or the subject alone from an older hub. */
const actWho = (sub: string, name: string | undefined): string =>
  name && name !== sub ? `${logToken(name)}(${logToken(sub)})` : logToken(sub);

/** Writes one audit line for each write, after it is answered. */
export const auditNodeWrites: MiddlewareHandler = async (context, next) => {
  await next();
  if (!needsAudit(context)) return;
  console.log(
    `audit caller=${callerOf(context)}${actPartOf(context)} ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
  );
};
