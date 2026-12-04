import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { join } from "node:path";
import { cliConfigRoute } from "./auth/api/cli";
import type { User, UserAuthStrategy } from "./auth/user";
import type { Config, HostConfig } from "./config/parse";
import { hostAdminApi, renameHandler } from "./hosts/api/admin";
import { enrollmentApi } from "./hosts/api/enrollment";
import { hostsApi } from "./hosts/api/forward";
import type { HostClient } from "./hosts/client";
import { HostRegistry } from "./hosts/HostRegistry";
import type { NodeEvents } from "./hosts/NodeEvents";
import { InstanceIndex, InstancesStore, listWithMemory } from "./instances";
import type { BackgroundLookup, Instances } from "./instances";
import { instancesStream } from "./instances/api/stream";
import type { Cloner } from "./instances/cloner";
import { listDirs, makeDir, resolveChecked } from "./instances/folders";
import type { DirOwner } from "./instances/folders";
import type { AdoptDir } from "./instances/ownedir";
import {
  parseCloneRequest,
  parseLoginRequest,
  parseMkdirRequest,
  parseSettingsPatch,
  parseStartRequest,
} from "./instances/requests";
import { settingsFromArgs, settingsHelpFor } from "./instances/settings";
import { pushApi } from "./push/api/subscriptions";
import type { PushService } from "./push/PushService";
import { atLeast, enforceRoles, logToken } from "./roles";
import { backgroundPids } from "./sessions";
import type { BackgroundPlatform } from "./sessions";
import { allSessionsApi } from "./sessions/api/all";
import { permissionsApi } from "./sessions/api/permissions";
import { sessionApi } from "./sessions/api/session";
import { sessionsStream } from "./sessions/api/stream";
import { createBeatLoop } from "./sessions/beat";
import type { BeatLoop } from "./sessions/beat";
import { SessionCatalog } from "./sessions/SessionCatalog";
import { SessionIndex } from "./sessions/SessionIndex";
import type { SessionIndexOptions, SessionsEvent } from "./sessions/SessionIndex";
import { SessionsStore } from "./sessions/SessionsStore";
import { WatchFlag } from "./sessions/WatchFlag";
import { LOCAL_HOST } from "./shared/hostid";
import { HostPlatform } from "./shared/HostPlatform";
import { HttpError } from "./shared/HttpError";
import { INSTANCES_READ_HEADER } from "./shared/instancesread";
import { PathError, within } from "./shared/paths";
import type { ChangeSource, Timers } from "./shared/PollSource";
import type { Presence } from "./shared/presence";
import { isObject, readJson } from "./shared/requests";
import { sseResponse, trackStreams } from "./shared/sse";
import { VERSION } from "./shared/version";
import { sshApi } from "./ssh/api/hub";
import { sshManagedApi, sshNodeApi, unsupportedSshApi } from "./ssh/api/node";
import type { GrantStore } from "./ssh/hub/GrantStore";
import type { SshKeyStore } from "./ssh/hub/SshKeyStore";
import type { SshService } from "./ssh/hub/SshService";
import type { SshManagedRoutes, SshNodeOptions } from "./ssh/node/types";
import type { TargetStore } from "./ssh/TargetStore";
import { sudoApi, sudoPages } from "./sudo/api/hub";
import { sudoNodeApi } from "./sudo/api/node";
import type { SudoService } from "./sudo/hub/SudoService";
import type { SudoNodeOptions } from "./sudo/node/types";
import { UpdateRefused } from "./updates";
import type { ClientVersion, ClientVersionsLookup, DefinitionStatus, Updater, UpdateReport } from "./updates";
import { LatestError } from "./updates/latest";
import type { createLatestRelease } from "./updates/latest";
import type { createReleaseList } from "./updates/releaselist";
import { parseUpdateRequest } from "./updates/requests";
import { createUpdateTracker } from "./updates/tracker";
import type { UpdateHistory } from "./updates/UpdateHistory";
import type { UpdateLog } from "./updates/UpdateLog";
import type { UpdateRecord } from "./updates/UpdateRecord";
import { isPwaFile } from "./web/static";

/** The command-line client's surface: bearer-authenticated, mounted under `/cli`. */
export interface CliDeps {
  issuer: string;
  clientId: string;
  roleScope?: string;
  auth: MiddlewareHandler;
  makeClient: (hostConfig: HostConfig) => HostClient;
  enrollment: { hubKeys: string[] };
}

export interface Deps {
  cfg: Config;
  instances: Instances;
  userAuth: UserAuthStrategy;
  staticHandler?: MiddlewareHandler;
  dirOwner?: DirOwner;
  hostClients?: Map<string, HostClient>;
  hosts?: HostRegistry;
  cli?: CliDeps;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  update?: Updater;
  cloner?: Cloner;
  adoptDir?: AdoptDir;
  clientVersions?: ClientVersionsLookup;
  latest?: ReturnType<typeof createLatestRelease>;
  releaseList?: ReturnType<typeof createReleaseList>;
  updates?: UpdateRecord;
  /** Aborts when the hub stops. The update tracker then ends its waits for nodes, so that no probe outlives the hub. */
  stopSignal?: AbortSignal;
  history?: UpdateHistory;
  updateLog?: UpdateLog;
  presence?: { list(): Presence[]; onChange(fn: (presence: Presence) => void): () => void };
  keepaliveMs?: number;
  /** The hub passes the catalog, the started index and the store it built, so that one name cache and one copy serve every route. The caller feeds this index into this store. */
  sessions?: SessionCatalog;
  sessionIndex?: SessionIndex;
  sessionsStore?: SessionsStore;
  instanceIndex?: InstanceIndex;
  instancesStore?: InstancesStore;
  instanceBeatLoop?: BeatLoop;
  /** The platform pieces of background sessions of this machine. Without it, the background routes answer 501. */
  backgroundPlatform?: BackgroundPlatform;
  /** Whether SSH requests work on this machine, the host `local`. The settings help offers the SSH setting only then. */
  sshUsable: () => Promise<boolean>;
  /** The timers of the local watch flag and of the beat loop. Default: real timers. */
  watchTimers?: Timers;
  /** The hub passes the beat loop it built, so that its stop() can end it. */
  beatLoop?: BeatLoop;
  /** Push notifications. The routes are mounted at `/push` of the browser API and of the CLI API when this is set. */
  push?: PushService;
  /** SSH delegation. The routes are mounted at `/ssh` of the browser API and of the CLI API when this is set. */
  ssh?: {
    service: SshService;
    keys: SshKeyStore;
    targets: TargetStore;
    grants: GrantStore;
    /** True when the hub host `local` has SSH wiring. Without it `local` is not a host of the SSH routes. */
    local?: boolean;
  };
  /** Sudo approval. The routes are always mounted at `/sudo`; without the service they say sudo is not set up. */
  sudo?: SudoService;
}

const NO_PRESENCE = { list: (): Presence[] => [], onChange: () => () => {} };

const ID_RE = /^[0-9a-f]{12}$/;
const LOGIN_ID_RE = /^[0-9a-f]{32}$/;

/** The caller that an earlier middleware stored for the audit line. */
const callerOf = (context: { get: (key: never) => unknown }): string => {
  const caller: unknown = context.get("caller" as never);
  return typeof caller === "string" ? caller : "unknown";
};

function csrf(cfg: Config): MiddlewareHandler {
  let allowed: string;

  try {
    allowed = new URL(cfg.publicUrl).origin;
  } catch {
    allowed = cfg.publicUrl;
  }

  return async (context, next) => {
    if (context.req.method === "GET" || context.req.method === "HEAD" || context.req.method === "OPTIONS")
      return next();
    const media = (context.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (media !== "application/json") return context.json({ error: "content-type must be application/json" }, 415);
    const origin = context.req.header("origin");
    if (origin !== undefined && origin !== allowed) return context.json({ error: "forbidden origin" }, 403);
    return next();
  };
}

/** `adoptDir` replaces the owner change of a new folder (tests). */
export interface InstanceApiDeps {
  cfg: Config;
  instances: Instances;
  /** Whether SSH requests work on the node. The settings help offers the SSH setting only then. */
  sshUsable: () => Promise<boolean>;
  clientVersions?: ClientVersionsLookup;
  dirOwner?: DirOwner;
  update?: Updater;
  cloner?: Cloner;
  adoptDir?: AdoptDir;
  definition?: () => DefinitionStatus | undefined;
  sessions?: SessionCatalog;
  sessionIndex?: SessionIndex;
  /** The index that a change under `/instances` makes scan again. */
  instanceIndex?: Pick<InstanceIndex, "trigger">;
  /** The platform pieces of background sessions. Without it, the background routes answer 501. */
  backgroundPlatform?: BackgroundPlatform;
}

/** The session catalog of one app. Each app factory builds one, so that all its session routes share one name cache. */
export function sessionCatalogFor(cfg: Config): SessionCatalog {
  // The node's state folders (certificate, keys, managed hosts) are never served as a touched file.
  const refuseDirs = [cfg.stateDir, cfg.node?.tls.stateDir].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const dir = cfg.node?.tls.stateDir ?? cfg.stateDir;
  return new SessionCatalog({
    refuseDirs,
    ...(dir ? { chainFile: join(dir, "session-chains.json"), nameFile: join(dir, "session-names.json") } : {}),
  });
}

/** The cached list of the sessions of all instances of one app. One per app factory, like the catalog, and it runs its change source. */
function sessionIndexFor(
  instances: Instances,
  catalog: SessionCatalog,
  onEvent?: (e: SessionsEvent) => void,
  extra: Partial<SessionIndexOptions> = {},
): SessionIndex {
  const index = new SessionIndex({ instances, catalog, ...extra });
  // Subscribe before start(): the first event must not come before the subscription.
  if (onEvent) index.subscribe(onEvent);
  index.start();
  return index;
}

/** The process ids of the background sessions of each instance. An instance with no readable home has none. */
export function backgroundLookupFor(instances: Instances): BackgroundLookup {
  return async (list) => {
    const targets = await Promise.all(
      list.map(async (item) => {
        const found = await instances.claudeHome?.(item.id).catch(() => undefined);
        return found ? [{ id: item.id, path: found.path, home: found.home }] : [];
      }),
    );
    return backgroundPids(targets.flat());
  };
}

/** The instance, filesystem, node and update routes of one host (served for `local` by the hub and by a node). */
export function instanceApi(deps: InstanceApiDeps): Hono {
  const { cfg, instances, dirOwner, update, cloner, adoptDir, clientVersions, sshUsable } = deps;
  const hono = new Hono();
  const sessionCatalog = deps.sessions ?? sessionCatalogFor(cfg);
  const index = deps.sessionIndex ?? new SessionIndex({ instances, catalog: sessionCatalog });

  // A start, stop, pause, resume, restart or settings change moves sessions in or out of the list: scan again at once.
  hono.use("/instances/*", async (context, next) => {
    await next();
    if (context.req.method === "GET" || context.res.status >= 400) return;
    index.trigger({ scope: "all" });
    deps.instanceIndex?.trigger({ scope: "all" });
  });
  hono.get("/sessions", async (context) => context.json(await index.get()));

  hono.get("/node", async (context) => {
    let clients: ClientVersion[] | undefined = [];

    try {
      clients = (await clientVersions?.()) ?? [];
    } catch (caught) {
      clients = undefined; // no `clients` field: the hub shows "client not reported", not "no client"
      console.error(`client versions failed: ${caught instanceof Error ? caught.message : String(caught)}`);
    }

    const definition = deps.definition?.();
    return context.json({
      ok: true,
      name: cfg.name,
      version: VERSION,
      platform: process.platform,
      clone: cloner !== undefined,
      ...(clients ? { clients } : {}),
      ...(definition ? { definition } : {}),
    });
  });
  hono.post("/update", async (context) => {
    const { release } = parseUpdateRequest(await readJson(context));
    if (!update) throw new HttpError(501, "update is not available on this host");
    let report: UpdateReport;

    try {
      report = await update.run(release);
    } catch (caught) {
      if (caught instanceof UpdateRefused) throw new HttpError(caught.status, caught.message);
      console.error(caught);
      // On purpose the message goes back to the caller: an authenticated admin needs the reason in the update report.
      throw new HttpError(500, caught instanceof Error ? caught.message : String(caught));
    }

    // Client files changed, so the cached client versions are old.
    if (
      report.status === "clients-only" ||
      report.status === "restarting" ||
      report.clients.some((clientResult) => clientResult.status === "updated")
    )
      clientVersions?.reset?.();
    // 202: the watchdog restarts the service a moment after this answer is sent.
    return context.json(report, report.status === "restarting" ? 202 : 200);
  });

  const background = backgroundLookupFor(instances);
  hono.get("/instances", async (context) => {
    // The web drops a pushed list that is older than this read.
    const readAt = new Date().toISOString();
    const list = await listWithMemory(instances, background);
    context.header(INSTANCES_READ_HEADER, readAt);
    return context.json(list);
  });
  hono.post("/instances", async (context) => {
    const input = parseStartRequest(await readJson(context));
    // A folder that git still writes to is not ready, and a failed clone removes it. This check comes before trust.
    const busy = cloner?.activeClones() ?? [];

    if (busy.length > 0) {
      // Resolved as `start` resolves it. A path that does not resolve goes on to `start`, which gives its own error.
      const real = await resolveChecked(input.path, cfg.roots).catch(() => undefined);
      if (real !== undefined && busy.some((item) => within(real, item)))
        throw new HttpError(409, "a clone is still running in that folder");
    }

    const { createSession, spawnMode, sshRequests, sudoRequests, ...rest } = input;
    const settings = {
      ...(createSession === undefined ? {} : { createSession }),
      ...(spawnMode === undefined ? {} : { spawnMode }),
      ...(sshRequests === undefined ? {} : { sshRequests }),
      ...(sudoRequests === undefined ? {} : { sudoRequests }),
    };
    return context.json(
      await instances.start({ ...rest, ...(Object.keys(settings).length > 0 ? { settings } : {}) }),
      201,
    );
  });
  hono.delete("/instances/:id", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    await instances.stop(id);
    return context.body(null, 204);
  });
  hono.post("/instances/:id/pause", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    if (!instances.pause) throw new HttpError(501, "pause is not supported on this node");
    await instances.pause(id);
    return context.body(null, 204);
  });
  hono.post("/instances/:id/resume", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    if (!instances.resume) throw new HttpError(501, "resume is not supported on this node");
    await instances.resume(id);
    return context.body(null, 204);
  });
  // The defaults are what a start that names no settings gets: the operator list claude_rc_args decides them.
  hono.get("/instance-settings", async (context) =>
    context.json({
      ...settingsHelpFor(await sshUsable(), HostPlatform.current().name === "linux"),
      defaults: settingsFromArgs(cfg.claudeRcArgs),
    }),
  );
  hono.patch("/instances/:id", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    const patch = parseSettingsPatch(await readJson(context));
    if (!instances.update) throw new HttpError(501, "settings are not supported on this node");
    return context.json(await instances.update(id, patch));
  });
  hono.post("/instances/:id/restart", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    if (!instances.restart) throw new HttpError(501, "restart is not supported on this node");
    await instances.restart(id);
    return context.body(null, 204);
  });
  hono.get("/instances/:id/logs", async (context) => {
    const id = context.req.param("id");
    if (!ID_RE.test(id)) throw new HttpError(400, "invalid instance id");
    const raw = context.req.query("lines");
    let lines = 100;

    if (raw !== undefined) {
      if (!/^-?\d+$/.test(raw)) throw new HttpError(400, "lines must be an integer");
      lines = Number.parseInt(raw, 10);
    }

    return context.json({ log: await instances.logs(id, lines) });
  });

  hono.get("/users", async (context) => context.json(await instances.users()));
  hono.get("/fs", async (context) => {
    const user = context.req.query("user");
    if (user === "") throw new HttpError(400, "user must not be empty");
    const trusted = await instances.trustFilter(user);
    return context.json(await listDirs(context.req.query("path"), cfg.roots, false, trusted));
  });
  hono.post("/fs/mkdir", async (context) => {
    const body = parseMkdirRequest(await readJson(context));
    // The owner is resolved first, so an unknown user makes no folder.
    const owner = body.user === undefined ? dirOwner : ((await instances.dirOwnerFor(body.user)) ?? dirOwner);
    return context.json(await makeDir(body.parent, body.name, cfg.roots, owner, adoptDir), 201);
  });

  if (cloner) {
    hono.post("/clone", async (context) =>
      context.json(await cloner.cloneStart(parseCloneRequest(await readJson(context))), 202),
    );
    hono.get("/clone/:id", async (context) => {
      const id = context.req.param("id");
      if (!LOGIN_ID_RE.test(id)) throw new HttpError(400, "invalid clone id");
      return context.json(await cloner.cloneStatus(id));
    });
    hono.get("/github/repos", async (context) => {
      const user = context.req.query("user");
      if (user === "") throw new HttpError(400, "user must not be empty");
      return context.json(await cloner.repos(user));
    });
    hono.post("/github/login", async (context) =>
      context.json(await cloner.loginStart(parseLoginRequest(await readJson(context)).user), 202),
    );
    hono.get("/github/login/:id", async (context) => {
      const id = context.req.param("id");
      if (!LOGIN_ID_RE.test(id)) throw new HttpError(400, "invalid login id");
      return context.json(await cloner.loginStatus(id));
    });
  }

  hono.route(
    "/instances/:id/sessions",
    sessionApi({
      instances,
      sessions: sessionCatalog,
      ...(deps.backgroundPlatform ? { backgroundPlatform: deps.backgroundPlatform } : {}),
    }),
  );
  hono.route("/instances/:id", permissionsApi({ instances, sessions: sessionCatalog }));

  hono.all("*", (context) => context.json({ error: "not found" }, 404));
  // A caller that serves these routes by `request()` (the hub list of all sessions) gets the JSON error, not Hono's plain 500.
  hono.onError(onError);
  return hono;
}

export function onError(err: Error, context: Context) {
  if (err instanceof HttpError || err instanceof PathError) {
    const extra = err instanceof HttpError ? err.extra : undefined;
    return context.json({ ...(isObject(extra) ? extra : {}), error: err.message }, err.status as 400);
  }

  console.error(err);
  return context.json({ error: "internal error" }, 500);
}

const isWrite = (method: string) => method !== "GET" && method !== "HEAD" && method !== "OPTIONS";

/** The heartbeats of a hub. They change nothing, so they write no audit line. */
const WATCH_PATHS = new Set(["/api/sessions/watch", "/api/instance-watch"]);

/** A node accepts at most this many open event connections. */
const MAX_EVENT_CONNECTIONS = 8;

/** The API of a node: no browser surface, bearer auth, JSON-only writes, audit log. */
export function createNodeApp(deps: {
  cfg: Config;
  instances: Instances;
  auth: MiddlewareHandler;
  dirOwner?: DirOwner;
  update?: Updater;
  cloner?: Cloner;
  clientVersions?: ClientVersionsLookup;
  events?: NodeEvents;
  keepaliveMs?: number;
  definition?: () => DefinitionStatus | undefined;
  sessionSource?: ChangeSource;
  instanceSource?: ChangeSource;
  watchTimers?: Timers;
  sessions?: SessionCatalog;
  /** The SSH grant routes. Without it every route under `/ssh` answers 501. */
  ssh?: SshNodeOptions;
  /** The sudo routes (`/sudo`). Without it they do not exist. */
  sudo?: SudoNodeOptions;
  /** Whether SSH requests work on the node. The settings help offers the SSH setting only then. */
  sshUsable: () => Promise<boolean>;
  /** The managed target routes (`/ssh/hostkey`, `/ssh/authorize`). They work on a Windows node too. */
  sshManaged?: SshManagedRoutes;
  /** The platform pieces of background sessions. Without it, the background routes answer 501. */
  backgroundPlatform?: BackgroundPlatform;
}): Hono {
  const { cfg, instances, auth, dirOwner, update, cloner, clientVersions, events } = deps;
  const app = new Hono();
  trackStreams(app);
  app.get("/healthz", (context) => context.json({ ok: true }));

  const api = new Hono();
  api.use("*", auth);
  api.use("*", async (context, next) => {
    if (!isWrite(context.req.method)) return next();
    const media = (context.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (media !== "application/json") return context.json({ error: "content-type must be application/json" }, 415);
    await next();
  });
  api.use("*", async (context, next) => {
    await next();

    // The hub heartbeat comes every 20 seconds from each hub and changes nothing that an audit needs.
    if (
      isWrite(context.req.method) &&
      !(context.req.method === "POST" && WATCH_PATHS.has(new URL(context.req.url).pathname))
    ) {
      const act = context.get("act" as never) as { actSub?: string; actRole?: string } | undefined;
      const actPart = act?.actSub ? ` act=${logToken(act.actSub)}/${logToken(act.actRole ?? "unknown")}` : "";
      console.log(
        `audit caller=${callerOf(context)}${actPart} ${context.req.method} ${new URL(context.req.url).pathname} ${context.res.status}`,
      );
    }
  });

  if (events) {
    let open = 0;
    api.get("/events", (context) => {
      if (open >= MAX_EVENT_CONNECTIONS) return context.json({ error: "too many event connections" }, 429);
      open++;
      const keepaliveMs = deps.keepaliveMs ?? 15_000;
      return sseResponse(context, async (stream) => {
        let unsubscribe = () => {};

        // Only a hub reads this stream. A sudo request that it carried ends when it closes (SudoBroker.hubStream).
        let endHubStream = () => {};

        const timer = setInterval(() => void stream.write(": keepalive\n\n").catch(() => {}), keepaliveMs);
        const done = new Promise<void>((resolve) => {
          stream.onAbort(resolve);
        });

        try {
          // Queue the snapshot and the kept lines, then listen, all without a gap. The stream keeps the order of the writes.
          const first = [
            stream.writeSSE({
              event: "snapshot",
              data: JSON.stringify({
                version: VERSION,
                update: events.snapshotUpdate(),
                sessions: events.latestSessions(),
                instances: events.latestInstances(),
              }),
            }),
          ];
          for (const line of events.lines()) first.push(stream.writeSSE({ event: "log", data: JSON.stringify(line) }));
          unsubscribe = events.subscribe((nodeEvent) => {
            const { type, ...data } = nodeEvent;
            void stream.writeSSE({ event: type, data: JSON.stringify(data) }).catch(() => {});
          });
          if (deps.sudo) endHubStream = deps.sudo.broker.hubStream();
          await Promise.all(first);
          await done;
        } finally {
          clearInterval(timer);
          unsubscribe();
          endHubStream();
          open--;
        }
      });
    });
  }

  const sessions = deps.sessions ?? sessionCatalogFor(cfg);
  const sessionIndex = sessionIndexFor(
    instances,
    sessions,
    events
      ? (event) => {
          events.emit(event);
        }
      : undefined,
    deps.sessionSource ? { source: deps.sessionSource } : {},
  );
  // A hub that watches this node sends a heartbeat. Node only: the hub forwards /api/hosts/local/* to instanceApi as a whole.
  const watch = new WatchFlag({ target: sessionIndex, ...(deps.watchTimers ? { timers: deps.watchTimers } : {}) });
  api.post("/sessions/watch", (context) => {
    watch.beat();
    return context.body(null, 204);
  });
  // Only a node with an event stream has somewhere to send the list.
  let instanceIndex: InstanceIndex | undefined;

  if (events) {
    instanceIndex = new InstanceIndex({
      instances,
      background: backgroundLookupFor(instances),
      ...(deps.instanceSource ? { source: deps.instanceSource } : {}),
    });
    instanceIndex.subscribe((event) => {
      events.emit(event);
    });
    instanceIndex.start();
    const instanceWatch = new WatchFlag({
      target: instanceIndex,
      ...(deps.watchTimers ? { timers: deps.watchTimers } : {}),
    });
    // Not under `/instances/`: each write there starts a session scan.
    api.post("/instance-watch", (context) => {
      instanceWatch.beat();
      return context.body(null, 204);
    });
  }

  // The managed routes come first. A path they do not know falls through to the grant router.
  if (deps.sshManaged) api.route("/ssh", sshManagedApi(deps.sshManaged));
  api.route("/ssh", deps.ssh ? sshNodeApi(deps.ssh) : unsupportedSshApi());
  if (deps.sudo) api.route("/sudo", sudoNodeApi(deps.sudo));
  api.route(
    "/",
    instanceApi({
      cfg,
      instances,
      dirOwner,
      sessions,
      sessionIndex,
      ...(instanceIndex ? { instanceIndex } : {}),
      ...(deps.definition ? { definition: deps.definition } : {}),
      ...(update ? { update } : {}),
      ...(cloner ? { cloner } : {}),
      ...(clientVersions ? { clientVersions } : {}),
      sshUsable: deps.sshUsable,
      ...(deps.backgroundPlatform ? { backgroundPlatform: deps.backgroundPlatform } : {}),
    }),
  );
  app.route("/api", api);
  app.onError(onError);
  return app;
}

export function createApp(deps: Deps): Hono {
  const { cfg, instances, userAuth, staticHandler, dirOwner, update, cloner, adoptDir, clientVersions } = deps;
  const app = new Hono();
  trackStreams(app);

  app.get("/healthz", (context) => context.json({ ok: true }));
  if (userAuth.routes) app.route("/auth", userAuth.routes);

  // The sudo pages. The callback needs no login (the state of the request is the proof). The open page is the target of
  // the push: the hub login, then the admin role. The login does not keep a deep link, so after it the user lands on `/`.
  const adminOnly: MiddlewareHandler = async (context, next) => {
    const user = context.get("user" as never) as User | undefined;
    const role = user?.role ?? "read";
    if (role === "none" || !atLeast(role, "admin")) return context.html("<p>This page needs the admin role.</p>", 403);
    await next();
  };

  app.route(
    "/sudo",
    sudoPages({
      service: deps.sudo,
      guards: [userAuth.middleware, adminOnly],
    }),
  );

  const api = new Hono();
  api.use("*", userAuth.middleware);
  api.use("*", enforceRoles("/api"));
  api.use("*", csrf(cfg));

  api.get("/me", (context) =>
    context.json({
      ...(context.get("user" as never) as User),
      ...(userAuth.logoutUrl ? { logoutUrl: userAuth.logoutUrl } : {}),
    }),
  );

  api.get("/latest", async (context) => {
    if (!deps.latest) throw new HttpError(501, "latest release is not available on this host");

    try {
      return context.json(await deps.latest.get());
    } catch (error) {
      if (error instanceof LatestError) throw new HttpError(503, error.message);
      throw error;
    }
  });

  api.get("/release-notes", async (context) => {
    if (!deps.releaseList) throw new HttpError(501, "release notes are not available on this host");
    const from = context.req.query("from");
    const to = context.req.query("to");
    if (!from || !to) throw new HttpError(400, "from and to are required");
    return context.json(await deps.releaseList.between(from, to));
  });

  const registry = deps.hosts ?? HostRegistry.memory(cfg.hosts, deps.hostClients ?? new Map<string, HostClient>());

  const probeVersion = async (host: string): Promise<string | undefined> => {
    try {
      const response = await registry
        .get(host)
        ?.client.call("GET", "/api/node", { timeoutMs: deps.probeTimeoutMs ?? 3_000 });
      const value = response && isObject(response.body) ? response.body.version : undefined;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const updates = deps.updates
    ? {
        record: deps.updates,
        tracker: createUpdateTracker({
          record: deps.updates,
          hubVersion: VERSION,
          probe: probeVersion,
          ...(deps.presence ? { presence: deps.presence } : {}),
          ...(deps.stopSignal ? { signal: deps.stopSignal } : {}),
        }),
        probe: probeVersion,
      }
    : undefined;
  // One catalog for both calls of forwarding(), so that the hub keeps one name cache.
  const sessions = deps.sessions ?? sessionCatalogFor(cfg);
  const store =
    deps.sessionsStore ?? new SessionsStore({ localName: cfg.name, registry, presence: deps.presence ?? NO_PRESENCE });

  const feedLocal = (event: SessionsEvent) => {
    store.set("local", event);
  };

  let sessionIndex: SessionIndex;

  if (!deps.sessionIndex) sessionIndex = sessionIndexFor(instances, sessions, feedLocal);
  else {
    sessionIndex = deps.sessionIndex;

    // A given index with a store built here: the caller could not feed it, so feed it now, with what it already sent.
    if (!deps.sessionsStore) {
      sessionIndex.subscribe(feedLocal);
      const last = sessionIndex.latest();
      if (last) feedLocal(last);
    }
  }

  const instancesStore =
    deps.instancesStore ??
    new InstancesStore({ localName: cfg.name, registry, presence: deps.presence ?? NO_PRESENCE });
  let instanceIndex = deps.instanceIndex;

  // The hub (hubmain.ts) passes its own index and stops it. An index that is built here is never stopped, and neither is
  // the session index above: their poll timers run until the process ends. Only tests come this way, and the timers do
  // not keep a process alive. This is left on purpose.
  if (!instanceIndex) {
    instanceIndex = new InstanceIndex({ instances, background: backgroundLookupFor(instances) });
    instanceIndex.subscribe((event) => {
      instancesStore.set("local", event);
    });
    instanceIndex.start();
  }

  // The node API of this machine: the host `local` for the forwarding routes.
  const localApi = instanceApi({
    cfg,
    instances,
    dirOwner,
    sessions,
    sessionIndex,
    instanceIndex,
    sshUsable: deps.sshUsable,
    ...(update ? { update } : {}),
    ...(cloner ? { cloner } : {}),
    ...(adoptDir ? { adoptDir } : {}),
    ...(clientVersions ? { clientVersions } : {}),
    ...(deps.backgroundPlatform ? { backgroundPlatform: deps.backgroundPlatform } : {}),
  });
  const forwarding = () =>
    hostsApi({
      cfg,
      local: localApi,
      registry,
      probeTimeoutMs: deps.probeTimeoutMs,
      requestTimeoutMs: deps.requestTimeoutMs,
      ...(deps.latest ? { latest: deps.latest } : {}),
      ...(updates ? { updates } : {}),
      sessionsAvailable: (host) => store.available(host),
    });
  // The web page renames a host. It cannot add or remove one: that stays with the CLI.
  api.patch("/hosts/:id", async (context, next) => {
    await renameHandler(registry)(context, next);
    const response = context.get("user" as never) as User | undefined;
    console.log(
      `audit user=${response?.username ?? response?.sub ?? "unknown"} role=${response?.role ?? "read"} host=${context.req.param("id")} PATCH ${new URL(context.req.url).pathname} ${context.res.status}`,
    );
  });
  const allSessions = allSessionsApi({ store });
  // While a sessions stream is open, the beat loop tells every node, and the local index, that somebody watches.
  const timerOpt = deps.watchTimers ? { timers: deps.watchTimers } : {};
  const beat =
    deps.beatLoop ??
    createBeatLoop({
      registry,
      presence: deps.presence ?? NO_PRESENCE,
      local: new WatchFlag({ target: sessionIndex, ...timerOpt }),
      ...timerOpt,
    });
  // Browsers only: a CLI client must never count as a viewer. Before the /sessions mount, so that it wins.
  api.get(
    "/sessions/events",
    sessionsStream({ store, viewers: beat, ...(deps.keepaliveMs ? { keepaliveMs: deps.keepaliveMs } : {}) }),
  );
  api.route("/sessions", allSessions);
  // A second beat loop: watching instances must not speed up the session scans.
  const instanceBeat =
    deps.instanceBeatLoop ??
    createBeatLoop({
      registry,
      presence: deps.presence ?? NO_PRESENCE,
      local: new WatchFlag({ target: instanceIndex, ...timerOpt }),
      path: "/api/instance-watch",
      ...timerOpt,
    });
  api.get(
    "/instances/events",
    instancesStream({
      store: instancesStore,
      viewers: instanceBeat,
      ...(deps.keepaliveMs ? { keepaliveMs: deps.keepaliveMs } : {}),
    }),
  );
  api.route("/hosts", forwarding());

  const ssh = () => {
    const { ssh: parts } = deps;
    if (!parts) return undefined;
    const { local, ...rest } = parts;
    return sshApi({
      ...rest,
      hostAddress: (hostId) => {
        // The address of `local` is never derived: the public URL names another machine.
        if (hostId === LOCAL_HOST) return undefined;
        const url = registry.get(hostId)?.host.url;

        try {
          return url ? new URL(url).hostname.replace(/^\[|\]$/g, "") : undefined;
        } catch {
          return undefined;
        }
      },
      hostIds: () => [...(local ? [LOCAL_HOST] : []), ...registry.list().map((entry) => entry.host.id)],
      user: (context) => {
        const current = context.get("user" as never) as User | undefined;
        return current?.username ?? current?.sub ?? "unknown";
      },
    });
  };

  const sshRoutes = ssh();
  if (sshRoutes) api.route("/ssh", sshRoutes);

  const pushRoutes = deps.push
    ? pushApi({
        push: deps.push,
        user: (context) => {
          const current = context.get("user" as never) as User | undefined;
          return current?.username ?? current?.sub ?? "unknown";
        },
      })
    : undefined;
  if (pushRoutes) api.route("/push", pushRoutes);
  const sudoRoutes = sudoApi({
    service: deps.sudo,
    user: (context) => {
      const current = context.get("user" as never) as User | undefined;
      return current?.username ?? current?.sub ?? "unknown";
    },
  });
  api.route("/sudo", sudoRoutes);
  api.get("/updates/history", (context) =>
    deps.history ? context.json(deps.history.list()) : context.json({ error: "update history not available" }, 501),
  );
  api.get("/updates", (context) =>
    deps.updates ? context.json(deps.updates.list()) : context.json({ error: "update record not available" }, 501),
  );
  /** The hub stream: a snapshot, then `update`, `log` and `presence` events. Used by the browser route and the CLI route. */
  let openStreams = 0;

  const hubEvents = (context: Context): Response => {
    const record = deps.updates;
    if (!record) return context.json({ error: "update record not available" }, 501);
    const keepaliveMs = deps.keepaliveMs ?? 15_000;
    return sseResponse(context, async (stream) => {
      const openedAt = Date.now();
      openStreams++;
      console.log(`[events] stream opened (${openStreams} open)`);
      const send = (event: string, data: unknown) =>
        void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
      // Listen before reading the state so a change in between is not lost (a duplicate is fine: the client replaces by host).
      const offs = [
        record.onChange((updateEntry) => {
          send("update", updateEntry);
        }),
        deps.updateLog
          ? deps.updateLog.onLine((event) => {
              send("log", event);
            })
          : () => {},
        deps.presence
          ? deps.presence.onChange((presence) => {
              send("presence", presence);
            })
          : () => {},
      ];
      const timer = setInterval(() => void stream.write(": keepalive\n\n").catch(() => {}), keepaliveMs);
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        for (const off of offs) off();
        openStreams--;
        console.log(
          `[events] stream closed after ${Math.round((Date.now() - openedAt) / 1000)}s (${openStreams} open)`,
        );
      };

      const done = new Promise<void>((resolve) => {
        stream.onAbort(() => {
          close();
          resolve();
        });
      });

      try {
        await stream.writeSSE({
          event: "snapshot",
          data: JSON.stringify({
            updates: record.list(),
            logs: deps.updateLog?.all() ?? {},
            presence: deps.presence?.list() ?? [],
          }),
        });
        await done;
      } finally {
        close();
      }
    });
  };

  api.get("/events", hubEvents);
  api.all("*", (context) => context.json({ error: "not found" }, 404));
  app.route("/api", api);

  if (deps.cli) {
    const cli = deps.cli;
    app.route("/cli/config", cliConfigRoute(cli));
    const cliApi = new Hono();
    cliApi.use("*", cli.auth);
    cliApi.use("*", enforceRoles("/cli/api"));
    cliApi.use("*", csrf(cfg));
    cliApi.get("/me", (context) => context.json(context.get("user" as never) as User));
    cliApi.get("/events", hubEvents);
    cliApi.route("/node-enrollment", enrollmentApi(cli.enrollment));
    cliApi.route("/sessions", allSessions);
    // Host management first, so that `probe` is never read as a host id by the forwarding routes.
    cliApi.route("/hosts", hostAdminApi({ registry, makeClient: cli.makeClient }));
    cliApi.route("/hosts", forwarding());
    // The same router as the browser API, so that both mounts share one setup guard.
    if (sshRoutes) cliApi.route("/ssh", sshRoutes);
    if (pushRoutes) cliApi.route("/push", pushRoutes);
    cliApi.route("/sudo", sudoRoutes);
    cliApi.all("*", (context) => context.json({ error: "not found" }, 404));
    app.route("/cli/api", cliApi);
    app.all("/cli/*", (context) => context.json({ error: "not found" }, 404));
  }

  if (staticHandler)
    app.get(
      "*",
      (context, next) => (isPwaFile(new URL(context.req.url).pathname) ? next() : userAuth.middleware(context, next)),
      staticHandler,
    );

  app.onError(onError);

  return app;
}
