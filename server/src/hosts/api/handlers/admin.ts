import type { Context, Env, Handler, MiddlewareHandler } from "hono";
import type { User } from "../../../auth";
import { HttpError } from "../../../shared/HttpError";
import { readObject } from "../../../shared/requests";
import type { HostEnrollment } from "../../HostEnrollment";
import type { HostRegistry } from "../../HostRegistry";

/** What the router puts on the context for these handlers. */
export interface HostAdminVariables {
  adminRegistry: Pick<HostRegistry, "rename" | "remove">;
  adminEnrollment: Pick<HostEnrollment, "probe" | "enroll">;
}

type Route = Handler<{ Variables: HostAdminVariables }>;

/** `PATCH /:id` with `{ name }`: changes the display name of a managed host. Used by the CLI route and by the web page. */
async function rename<Environment extends Env>(
  context: Context<Environment>,
  registry: Pick<HostRegistry, "rename">,
): Promise<Response> {
  const id = context.req.param("id") ?? "";
  context.set("auditHost" as never, id as never);
  const body = await readObject(context);
  if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 64)
    throw new HttpError(400, "name is required: a non-empty string of at most 64 characters");
  const hostEntry = await registry.rename(id, body.name.trim());

  return context.json({ id, name: hostEntry.host.name, url: hostEntry.host.url, source: hostEntry.source });
}

export function renameHandler(registry: Pick<HostRegistry, "rename">): MiddlewareHandler {
  return (context) => rename(context, registry);
}

const callerName = (user: User | undefined): string => user?.username ?? user?.sub ?? "unknown";

const callerRole = (user: User | undefined): string => user?.role ?? "read";

/** The audit line of a change to a managed host. */
export function hostChangeLine(context: Context, host: string | undefined, method: string): string {
  const user = context.get("user" as never) as User | undefined;
  return `audit user=${callerName(user)} role=${callerRole(user)} host=${host} ${method} ${new URL(context.req.url).pathname} ${context.res.status}`;
}

// Audit every add and remove. Attached per route, because this router is mounted next to the forwarding routes.
export const auditHostChange: MiddlewareHandler = async (context, next) => {
  await next();
  const host = (context.get("auditHost" as never) as string | undefined) ?? "unknown";
  console.log(hostChangeLine(context, host, context.req.method));
};

export const probeHost: Route = async (context) =>
  context.json(await context.var.adminEnrollment.probe(await readObject(context)));

export const addHost: Route = async (context) => {
  const body = await readObject(context);
  if (typeof body.id === "string") context.set("auditHost" as never, body.id as never);
  const host = await context.var.adminEnrollment.enroll(body);

  return context.json({ id: host.id, name: host.name, url: host.url, source: "managed" }, 201);
};

export const renameHost: Route = (context) => rename(context, context.var.adminRegistry);

export const removeHost: Route = async (context) => {
  const id = context.req.param("id") ?? "";
  context.set("auditHost" as never, id as never);
  await context.var.adminRegistry.remove(id);

  return context.body(null, 204);
};
