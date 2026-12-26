import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { browserStepApi } from "./auth/api/browserstep";
import { cliConfigRoute } from "./auth/api/cli";
import type { CliLogin } from "./auth/api/handlers/cli";
import { csrf } from "./auth/api/handlers/csrf";
import { browserMeRoute, cliMeRoute } from "./auth/api/handlers/me";
import type { BrowserStep } from "./auth/BrowserStep";
import type { UserAuthStrategy } from "./auth/user";
import type { Config, HostConfig } from "./config/parse";
import type { NodeSshPart } from "./dependency-injection/node";
import type { HostRouteObjects } from "./dependency-injection/routes";
import { healthz, notFound, onError } from "./fallbacks";
import type { hostAdminApi } from "./hosts/api/admin";
import { enrollmentApi } from "./hosts/api/enrollment";
import type { hostsApi } from "./hosts/api/forward";
import { nodeEventsRoute } from "./hosts/api/handlers/nodeevents";
import { auditNodeWrites, requireJsonWrites } from "./hosts/api/handlers/nodeguards";
import { auditedRename } from "./hosts/api/handlers/rename";
import type { HostClient } from "./hosts/client";
import type { HostRegistry } from "./hosts/HostRegistry";
import type { NodeStreamState } from "./hosts/NodeStreamState";
import type { Instances, NodeInstanceFeed } from "./instances";
import { cloneApi } from "./instances/api/clone";
import { foldersApi } from "./instances/api/folders";
import { noSessionsHere } from "./instances/api/handlers/hubonly";
import { rescanAfterWrite } from "./instances/api/handlers/rescan";
import { watchInstancesRoute } from "./instances/api/handlers/watch";
import { guardInstanceWrites } from "./instances/api/handlers/writeguard";
import { instancesApi } from "./instances/api/instances";
import type { Cloner } from "./instances/cloner";
import type { DirOwner } from "./instances/folders";
import type { AdoptDir } from "./instances/ownedir";
import { pushApi } from "./push/api/subscriptions";
import type { PushService } from "./push/PushService";
import { enforceRoles } from "./roles";
import { allSessionsApi } from "./sessions/api/all";
import { localSessionsRoute } from "./sessions/api/handlers/local";
import { watchProcessesRoute } from "./sessions/api/handlers/processwatch";
import { watchSessionsRoute } from "./sessions/api/handlers/watch";
import { permissionsApi } from "./sessions/api/permissions";
import { sessionApi } from "./sessions/api/session";
import type { ProcessWatches } from "./sessions/ProcessWatches";
import type { SessionCatalog } from "./sessions/SessionCatalog";
import type { SessionIndex } from "./sessions/SessionIndex";
import type { SessionsStore } from "./sessions/SessionsStore";
import { trackStreams } from "./shared/sse";
import type { Timers } from "./shared/timers";
import type { sshApi } from "./ssh/api/hub";
import { adminOnlyPage } from "./sudo/api/handlers/admin";
import { sudoApi, sudoPages } from "./sudo/api/hub";
import { sudoNodeApi } from "./sudo/api/node";
import type { SudoChangeService } from "./sudo/hub/SudoChangeService";
import type { SudoService } from "./sudo/hub/SudoService";
import type { SudoNodeOptions } from "./sudo/node/types";
import { hubEventsRoute } from "./updates/api/handlers/events";
import { updatesApi } from "./updates/api/hub";
import { nodeApi } from "./updates/api/node";
import type { HubEventsService } from "./updates/HubEventsService";
import type { createLatestRelease } from "./updates/latest";
import type { NodeService } from "./updates/NodeService";
import type { createReleaseList } from "./updates/releaselist";
import type { UpdateHistory } from "./updates/UpdateHistory";
import type { UpdateLog } from "./updates/UpdateLog";
import type { UpdateRecord } from "./updates/UpdateRecord";
import { pageGuard } from "./web/api/handlers/pageguard";

/**
 * The command-line client's surface, mounted under `/cli`. `auth` checks the bearer token of the CLI client, or, in
 * `trusted-network` mode, runs the same gate as the browser. The login fields go to `GET /cli/config`.
 */
export type CliDeps = CliLogin & {
  auth: MiddlewareHandler;
  /** The browser-tab steps of the Android app. Set when the hub logs the app in. */
  browserSteps?: BrowserStep;
  makeClient: (hostConfig: HostConfig) => HostClient;
  enrollment: { hubKeys: string[] };
};

/** What the routes of the hub work on. dependency-injection/hub.ts makes each part. */
export interface HubAppParts {
  cfg: Config;
  userAuth: UserAuthStrategy;
  /** The user of a request, for the routes that act for one. */
  userName: (context: Context) => string;
  staticHandler?: MiddlewareHandler;
  registry: HostRegistry;
  /** The host routes. The browser API and the CLI API mount the same router. */
  forwarding: ReturnType<typeof hostsApi>;
  cli?: CliDeps;
  /** The host management routes of the CLI. Set when `cli` is set. */
  hostAdmin?: ReturnType<typeof hostAdminApi>;
  keepaliveMs?: number;
  latest?: ReturnType<typeof createLatestRelease>;
  releaseList?: ReturnType<typeof createReleaseList>;
  record?: UpdateRecord;
  history?: UpdateHistory;
  updateLog?: UpdateLog;
  /** The hub stream. Missing without an update record. */
  events?: HubEventsService;
  sessionsStore: SessionsStore;
  /** The browser streams of the session lists and of the instance lists. */
  sessionsEvents: (context: Context) => Response;
  instancesEvents: (context: Context) => Response;
  /** The browser stream of the process tree of one session. */
  processTreeEvents: (context: Context) => Response;
  /** Push notifications. The routes are mounted at `/push` of the browser API and of the CLI API when this is set. */
  push?: PushService;
  /** SSH delegation. The routes are mounted at `/ssh` of the browser API and of the CLI API when this is set. */
  ssh?: ReturnType<typeof sshApi>;
  /** Sudo approval. The routes are always mounted at `/sudo`; without the service they say sudo is not set up. */
  sudo?: SudoService;
  /** The device changes of sudo, at `/sudo/devices`. Without them those routes say sudo is not set up. */
  sudoChanges?: SudoChangeService;
}

export { onError };

/** `adoptDir` replaces the owner change of a new folder (tests). */
export interface InstanceApiDeps {
  cfg: Config;
  instances: Instances;
  /** Whether SSH requests work on the node. The settings help offers the SSH setting only then. */
  sshUsable: () => Promise<boolean>;
  dirOwner?: DirOwner;
  cloner?: Cloner;
  adoptDir?: AdoptDir;
  /** The facts and the update of this machine. */
  node: NodeService;
  sessions: SessionCatalog;
  sessionIndex: SessionIndex;
  /** The pushed instance list, which a change under `/instances` makes read again. */
  instanceFeed?: { trigger(request: { scope: "all" }): void };
  /** What the instance, session and permission routes work on. */
  routes: HostRouteObjects;
}

/** The instance, filesystem, node and update routes of one host (served for `local` by the hub and by a node). */
export function instanceApi(deps: InstanceApiDeps): Hono {
  const { cfg, instances, cloner } = deps;
  const hono = new Hono();
  const { sessions: sessionCatalog, sessionIndex: index } = deps;

  hono.use("/instances/*", rescanAfterWrite(index, deps.instanceFeed));
  const writes = guardInstanceWrites(deps.routes.writeGuard);
  hono.use("/instances/:id", writes);
  hono.use("/instances/:id/*", writes);
  hono.get("/sessions", localSessionsRoute(index));
  hono.route("/", nodeApi(deps.node));
  const { starter, list, sessionBackground: background, run, editor } = deps.routes;
  hono.route("/", instancesApi({ cfg, instances, sshUsable: deps.sshUsable, starter, list }));
  hono.route("/", foldersApi({ cfg, instances, dirOwner: deps.dirOwner, adoptDir: deps.adoptDir }));
  if (cloner) hono.route("/", cloneApi(cloner));
  hono.route("/instances/:id/sessions", sessionApi({ instances, catalog: sessionCatalog, background, run }));
  hono.route("/instances/:id", permissionsApi({ instances, sessions: sessionCatalog, editor }));

  hono.all("*", notFound);
  // A caller that serves these routes by `request()` (the hub list of all sessions) gets the JSON error, not Hono's plain 500.
  hono.onError(onError);
  return hono;
}

/** The routes of the host `local` on a hub that runs no sessions: what the hub says about itself, and its update. */
export function hubOnlyApi(node: NodeService): Hono {
  const hono = new Hono();
  hono.route("/", nodeApi(node));
  hono.all("*", noSessionsHere);
  hono.onError(onError);
  return hono;
}

/** The event stream of a node, when it has events. */
function mountNodeEvents(
  api: Hono,
  deps: { events?: NodeStreamState; keepaliveMs?: number; streamTimers?: Timers; sudo?: SudoNodeOptions },
): void {
  const { events, keepaliveMs, streamTimers, sudo } = deps;
  if (!events) return;
  const hubStream = sudo ? { hubStream: () => sudo.broker.hubStream() } : {};
  const timers = streamTimers ? { timers: streamTimers } : {};
  api.get("/events", nodeEventsRoute({ events, keepaliveMs, ...timers, ...hubStream }));
}

/** What the API of a node works on. dependency-injection/node.ts makes each part. */
export interface NodeAppParts {
  auth: MiddlewareHandler;
  events?: NodeStreamState;
  keepaliveMs?: number;
  /** The timers of the keepalive of the event stream. Default: real timers. */
  streamTimers?: Timers;
  sshNode: NodeSshPart;
  /** Mounts the routes under `/ssh`. */
  mountSsh: (api: Hono) => void;
  /** Publishes `sessions.watch` on the node bus, which the session index reads. */
  sessionWatch: { beat(): void };
  processWatches: Pick<ProcessWatches, "beat">;
  instanceFeed?: NodeInstanceFeed;
  local: InstanceApiDeps;
}

/** The API of a node: no browser surface, bearer auth, JSON-only writes, audit log. */
export function createNodeApp(parts: NodeAppParts): Hono {
  const { sshNode, sessionWatch, instanceFeed } = parts;
  const app = new Hono();
  trackStreams(app);
  app.get("/healthz", healthz);

  const api = new Hono();
  api.use("*", parts.auth);
  api.use("*", requireJsonWrites);
  api.use("*", auditNodeWrites);
  const { events, keepaliveMs, streamTimers } = parts;
  mountNodeEvents(api, { events, keepaliveMs, streamTimers, sudo: sshNode.sudo });
  // A hub that watches this node sends a heartbeat. Node only: the hub forwards /api/hosts/local/* to instanceApi.
  api.post("/sessions/watch", watchSessionsRoute(sessionWatch));
  api.post("/process-watch", watchProcessesRoute(parts.processWatches));
  // Not under `/instances/`: each write there starts a session scan.
  if (instanceFeed) api.post("/instance-watch", watchInstancesRoute(instanceFeed));
  parts.mountSsh(api);
  if (sshNode.sudo) api.route("/sudo", sudoNodeApi(sshNode.sudo));
  api.route("/", instanceApi(parts.local));
  app.route("/api", api);
  app.onError(onError);

  return app;
}

/** The browser streams of the hub, and the list of all sessions. */
function mountHubStreams(api: Hono, parts: HubAppParts, allSessions: HubRoutes["allSessions"]): void {
  // Browsers only: a CLI client must never count as a viewer. Before the /sessions mount, so that it wins.
  api.get("/sessions/events", parts.sessionsEvents);
  api.route("/sessions", allSessions);
  // Its own heartbeat: watching instances must not speed up the session scans.
  api.get("/instances/events", parts.instancesEvents);
  api.get("/process-trees/events", parts.processTreeEvents);
}

/** The sudo pages. The callback needs no login (the state of the request is the proof). The open page is the target of
 * the push: the hub login, then the admin role. The login does not keep a deep link, so after it the user lands on `/`. */
function mountSudoPages(app: Hono, { sudo, userAuth }: HubAppParts): void {
  app.route("/sudo", sudoPages({ service: sudo, guards: [userAuth.middleware, adminOnlyPage] }));
}

/** The routers that the browser API and the CLI API both mount, and the registry that the CLI host routes manage. */
interface HubRoutes {
  registry: HostRegistry;
  forwarding: HubAppParts["forwarding"];
  allSessions: ReturnType<typeof allSessionsApi>;
  ssh: HubAppParts["ssh"];
  push: ReturnType<typeof pushApi> | undefined;
  sudo: ReturnType<typeof sudoApi>;
  events: (context: Context) => Response;
}

function hubRoutes(parts: HubAppParts): HubRoutes {
  const { registry, forwarding, sessionsStore: store, push, userName, sudo } = parts;

  return {
    registry,
    forwarding,
    allSessions: allSessionsApi({ store }),
    ssh: parts.ssh,
    push: push ? pushApi({ push, user: userName }) : undefined,
    sudo: sudoApi({ service: sudo, changes: parts.sudoChanges, user: userName }),
    events: hubEventsRoute(parts.events),
  };
}

/** The API of the browser: the login, the roles and the CSRF check first, then the routes of each area. */
function browserApi(parts: HubAppParts, routes: HubRoutes): Hono {
  const api = new Hono();
  api.use("*", parts.userAuth.middleware);
  api.use("*", enforceRoles("/api"));
  api.use("*", csrf(parts.cfg));
  api.get("/me", browserMeRoute(parts.userAuth));
  const { latest, releaseList, history, record } = parts;
  api.route("/", updatesApi({ latest, releaseList, history, record }));
  // The web page renames a host. It cannot add or remove one: that stays with the CLI.
  api.patch("/hosts/:id", auditedRename(parts.registry));
  mountHubStreams(api, parts, routes.allSessions);
  api.route("/hosts", routes.forwarding);
  if (routes.ssh) api.route("/ssh", routes.ssh);
  if (routes.push) api.route("/push", routes.push);
  api.route("/sudo", routes.sudo);
  api.get("/events", routes.events);
  api.all("*", notFound);
  return api;
}

/** The API of the command-line client: bearer login instead of the browser login, and host management. */
function mountCli(app: Hono, cli: CliDeps, { cfg, hostAdmin }: HubAppParts, routes: HubRoutes): void {
  app.route("/cli/config", cliConfigRoute(cli));
  const cliApi = new Hono();
  cliApi.use("*", cli.auth);
  cliApi.use("*", enforceRoles("/cli/api"));
  cliApi.use("*", csrf(cfg));
  cliApi.get("/me", cliMeRoute());
  cliApi.get("/events", routes.events);
  cliApi.route("/node-enrollment", enrollmentApi(cli.enrollment));
  cliApi.route("/sessions", routes.allSessions);
  // Host management first, so that `probe` is never read as a host id by the forwarding routes.
  if (hostAdmin) cliApi.route("/hosts", hostAdmin);
  cliApi.route("/hosts", routes.forwarding);
  // The same router as the browser API, so that both mounts share one setup guard.
  if (routes.ssh) cliApi.route("/ssh", routes.ssh);
  if (routes.push) cliApi.route("/push", routes.push);
  cliApi.route("/sudo", routes.sudo);
  if (cli.browserSteps) cliApi.route("/browser-step", browserStepApi(cli.browserSteps));
  cliApi.all("*", notFound);
  app.route("/cli/api", cliApi);
  app.all("/cli/*", notFound);
}

/** The API of the hub. It mounts the routes on the parts, and creates no service. */
export function createApp(parts: HubAppParts): Hono {
  const { userAuth, staticHandler, cli } = parts;
  const app = new Hono();
  trackStreams(app);
  app.get("/healthz", healthz);
  if (userAuth.routes) app.route("/auth", userAuth.routes);
  mountSudoPages(app, parts);
  const routes = hubRoutes(parts);
  app.route("/api", browserApi(parts, routes));
  if (cli) mountCli(app, cli, parts, routes);

  if (staticHandler) app.get("*", pageGuard(userAuth.middleware), staticHandler);

  app.onError(onError);

  return app;
}
