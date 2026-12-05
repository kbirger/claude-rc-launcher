import type { Context, Handler } from "hono";
import type { HostClient } from "../../client";
import type { DownloadRelay } from "../../DownloadRelay";
import type { HostAuditLog } from "../../HostAuditLog";
import type { ForwardKit, NodeCall } from "../forwardkit";

/** What the host router puts on the context for the handlers of the routes to a node. */
export interface RemoteVariables {
  forwardKit: ForwardKit;
  remoteAudit: Pick<HostAuditLog, "background" | "stop" | "ruleEdit" | "settings">;
  downloadRelay: Pick<DownloadRelay, "relay">;
}

export type RemoteRoute = Handler<{ Variables: RemoteVariables }>;

export type RemoteContext = Context<{ Variables: RemoteVariables }>;

type Call = (context: RemoteContext, client: HostClient) => ReturnType<NodeCall>;

/** A route that gives the answer of a node call to the browser. */
export const forwarded =
  (call: Call): RemoteRoute =>
  (context) =>
    context.var.forwardKit.forward((_inner, client) => call(context, client))(context);

/** Like `forwarded`, for routes that answer JSON only. */
export const forwardedJson =
  (call: Call): RemoteRoute =>
  (context) =>
    context.var.forwardKit.forwardJson((_inner, client) => call(context, client))(context);
