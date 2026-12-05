import type { Context, Handler, MiddlewareHandler } from "hono";
import { HOST_ID_RE } from "../../../shared/hostid";
import type { HostAuditLog } from "../../HostAuditLog";
import type { HostListing } from "../../HostListing";
import type { HostRegistry } from "../../HostRegistry";
import type { UpdateRecorder } from "../../UpdateRecorder";
import type { ForwardKit } from "../forwardkit";
import type { RemoteVariables } from "./remote";

/** What the host router puts on the context. */
export interface HostsVariables extends RemoteVariables {
  hostListing: Pick<HostListing, "list">;
  hostAudit: HostAuditLog;
  hostRegistry: Pick<HostRegistry, "get">;
  /** Missing without an update record. Then the update route is not mounted. */
  updateRecorder: Pick<UpdateRecorder, "begin" | "finish"> | undefined;
}

type HostsMiddleware = MiddlewareHandler<{ Variables: HostsVariables }>;

const userOf = (context: Context<{ Variables: HostsVariables }>): ReturnType<ForwardKit["userOf"]> =>
  context.var.forwardKit.userOf(context);

export const listHosts: Handler<{ Variables: HostsVariables }> = async (context) =>
  context.json(await context.var.hostListing.list());

/** Audits every state-changing request, local or remote. */
export const auditRequests: HostsMiddleware = async (context, next) => {
  await next();
  context.var.hostAudit.logRequest(userOf(context), context.req.method, new URL(context.req.url), context.res.status);
};

/** True for the hub itself and for a node of the registry. */
const isKnownMachine = (registry: HostsVariables["hostRegistry"], host: string): boolean =>
  host === "local" || (HOST_ID_RE.test(host) && Boolean(registry.get(host)));

/** Records each update of a machine. The answer to the browser is read from a clone and is never changed. */
export const recordUpdates: HostsMiddleware = async (context, next) => {
  const { updateRecorder, hostRegistry, hostAudit } = context.var;
  const host = context.req.param("host") ?? "";
  if (!updateRecorder || !isKnownMachine(hostRegistry, host)) return next();
  const wrote = await updateRecorder.begin(host, hostAudit.userName(userOf(context)));
  await next();
  // Another update owns the entry (or nothing was written): this request records nothing.
  if (wrote) await updateRecorder.finish(host, context.res);

  return undefined;
};

/** The local instance API is the node API. It names its caller in the audit line of a rule edit: here that is the hub user. */
export const nameLocalCaller: HostsMiddleware = async (context, next) => {
  context.set("caller" as never, context.var.hostAudit.userName(userOf(context)) as never);
  await next();
};

export const unknownRoute: Handler = (context) => context.json({ error: "not found" }, 404);
