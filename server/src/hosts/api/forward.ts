import { Hono } from "hono";
import { UPDATE_TIMEOUT_MS, REPOS_TIMEOUT_MS } from "./constants";
import { auditRequests, listHosts, nameLocalCaller, recordUpdates, unknownRoute } from "./handlers/forward";
import type { HostsVariables } from "./handlers/forward";
import type { RemoteVariables } from "./handlers/remote";
import { instanceRoutes } from "./instanceRoutes";
import { nodeRoutes } from "./nodeRoutes";
import { permissionRoutes } from "./permissionRoutes";
import { sessionRoutes } from "./sessionRoutes";

export type { HostInfo } from "../HostListing";
export { UPDATE_TIMEOUT_MS, REPOS_TIMEOUT_MS };

export interface HostsApiDeps {
  local: Hono;
  registry: HostsVariables["hostRegistry"];
  listing: HostsVariables["hostListing"];
  audit: HostsVariables["hostAudit"];
  kit: HostsVariables["forwardKit"];
  relay: HostsVariables["downloadRelay"];
  /** Records each update. Without it an update is not recorded. */
  recorder?: HostsVariables["updateRecorder"];
}

/**
 * `/api/hosts`: the host list, `local` (the hub's own instance API) and an allow-listed proxy to nodes.
 * Nothing of the inbound request is forwarded except the validated values below; the node is called with the
 * hub's own credential.
 */
export function hostsApi(deps: HostsApiDeps): Hono<{ Variables: HostsVariables }> {
  const app = new Hono<{ Variables: HostsVariables }>();

  app.use("*", async (context, next) => {
    context.set("hostListing", deps.listing);
    context.set("hostAudit", deps.audit);
    context.set("hostRegistry", deps.registry);
    context.set("updateRecorder", deps.recorder);
    context.set("forwardKit", deps.kit);
    context.set("remoteAudit", deps.audit);
    context.set("downloadRelay", deps.relay);
    await next();
  });
  app.get("/", listHosts);
  app.use("/:host/*", auditRequests);
  if (deps.recorder) app.post("/:host/update", recordUpdates);
  app.use("/local/*", nameLocalCaller);
  app.route("/local", deps.local);
  app.route("/:host", remoteRoutes());

  return app;
}

/** The allow-listed routes to a node. Any other path is a 404. */
function remoteRoutes(): Hono<{ Variables: RemoteVariables }> {
  const remote = new Hono<{ Variables: RemoteVariables }>();
  instanceRoutes(remote);
  sessionRoutes(remote);
  permissionRoutes(remote);
  nodeRoutes(remote);
  remote.all("*", unknownRoute);

  return remote;
}
