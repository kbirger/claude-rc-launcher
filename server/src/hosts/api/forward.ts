import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { Config } from "../../config";
import { HOST_ID_RE } from "../../shared/hostid";
import { VERSION } from "../../shared/version";
import type { LatestRelease, UpdateRecord, UpdateTracker } from "../../updates";
import { DownloadRelay } from "../DownloadRelay";
import { HostAuditLog } from "../HostAuditLog";
import { HostListing } from "../HostListing";
import type { HostRegistry } from "../HostRegistry";
import { UpdateRecorder } from "../UpdateRecorder";
import { UPDATE_TIMEOUT_MS, REPOS_TIMEOUT_MS } from "./constants";
import { createForwardKit } from "./forwardkit";
import type { ForwardKit } from "./forwardkit";
import { instanceRoutes } from "./instanceRoutes";
import { nodeRoutes } from "./nodeRoutes";
import { permissionRoutes } from "./permissionRoutes";
import { sessionRoutes } from "./sessionRoutes";

export type { HostInfo } from "../HostListing";
export { UPDATE_TIMEOUT_MS, REPOS_TIMEOUT_MS };

/** Audits every state-changing request, local or remote. */
const auditRequests =
  (audit: HostAuditLog, kit: ForwardKit): MiddlewareHandler =>
  async (context, next) => {
    await next();
    audit.logRequest(kit.userOf(context), context.req.method, new URL(context.req.url), context.res.status);
  };

/** Records each update of a machine. The answer to the browser is read from a clone and is never changed. */
const recordUpdates =
  (recorder: UpdateRecorder, registry: HostRegistry, audit: HostAuditLog, kit: ForwardKit): MiddlewareHandler =>
  async (context, next) => {
    const host = context.req.param("host") ?? "";
    if (host !== "local" && !(HOST_ID_RE.test(host) && registry.get(host))) return next();
    const wrote = await recorder.begin(host, audit.userName(kit.userOf(context)));
    await next();
    // Another update owns the entry (or nothing was written): this request records nothing.
    if (wrote) await recorder.finish(host, context.res);
    return undefined;
  };

/** The local instance API is the node API. It names its caller in the audit line of a rule edit: here that is the hub user. */
const nameLocalCaller =
  (audit: HostAuditLog, kit: ForwardKit): MiddlewareHandler =>
  async (context, next) => {
    context.set("caller" as never, audit.userName(kit.userOf(context)));
    await next();
  };

/**
 * `/api/hosts`: the host list, `local` (the hub's own instance API) and an allow-listed proxy to nodes.
 * Nothing of the inbound request is forwarded except the validated values below; the node is called with the
 * hub's own credential.
 */
export function hostsApi(options: {
  cfg: Config;
  local: Hono;
  registry: HostRegistry;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  latest?: { peek(): LatestRelease | undefined; get(): Promise<LatestRelease> };
  /** The hub's own version; only tests set it. */
  version?: string;
  /** Records each update: the record, its tracker and the call that reads the version of a node. */
  updates?: { record: UpdateRecord; tracker: UpdateTracker; probe(host: string): Promise<string | undefined> };
  /** Whether a host has session files, from the hub store. Without it a host entry has no `sessions` field. */
  sessionsAvailable?: (host: string) => boolean;
}): Hono {
  const hubVersion = options.version ?? VERSION;
  const audit = new HostAuditLog();
  const kit = createForwardKit({ registry: options.registry, requestTimeoutMs: options.requestTimeoutMs ?? 10_000 });
  const listing = new HostListing({
    cfg: options.cfg,
    local: options.local,
    registry: options.registry,
    probeTimeoutMs: options.probeTimeoutMs ?? 3_000,
    hubVersion,
    ...(options.latest ? { latest: options.latest } : {}),
    ...(options.sessionsAvailable ? { sessionsAvailable: options.sessionsAvailable } : {}),
  });
  const app = new Hono();

  app.get("/", async (context) => context.json(await listing.list()));
  app.use("/:host/*", auditRequests(audit, kit));

  const { updates } = options;

  if (updates) {
    const recorder = new UpdateRecorder({
      tracker: updates.tracker,
      probe: (host) => updates.probe(host),
      hubVersion,
    });
    app.post("/:host/update", recordUpdates(recorder, options.registry, audit, kit));
  }

  app.use("/local/*", nameLocalCaller(audit, kit));
  app.route("/local", options.local);
  app.route("/:host", remoteRoutes(kit, audit));
  return app;
}

/** The allow-listed routes to a node. Any other path is a 404. */
function remoteRoutes(kit: ForwardKit, audit: HostAuditLog): Hono {
  const remote = new Hono();
  instanceRoutes(remote, kit, audit);
  sessionRoutes(remote, kit, audit, new DownloadRelay());
  permissionRoutes(remote, kit, audit);
  nodeRoutes(remote, kit);
  remote.all("*", (context) => context.json({ error: "not found" }, 404));
  return remote;
}
