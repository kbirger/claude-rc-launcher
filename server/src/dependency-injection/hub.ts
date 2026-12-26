import type { Hono, MiddlewareHandler } from "hono";
import { createApp, hubOnlyApi, instanceApi } from "../app";
import { loadOrCreateHubKey } from "../auth/hubproof";
import type { HubKey } from "../auth/hubproof";
import type { JwtVerifier } from "../auth/jwt";
import type { OidcClient } from "../auth/oidc";
import type { PeerResolver } from "../auth/proxy";
import { userNameOf } from "../auth/user";
import { isHubOnly } from "../config/parse";
import type { Config, HostConfig } from "../config/parse";
import { HostRegistry } from "../hosts/HostRegistry";
import { hostScoped } from "../hosts/hubTopics";
import type { HubBus, HubTopics } from "../hosts/hubTopics";
import { NodeInstanceLister } from "../hosts/NodeInstanceLister";
import type { NodeWatcherFleet } from "../hosts/NodeWatcherFleet";
import { PresenceList } from "../hosts/PresenceList";
import { PresenceLog } from "../hosts/PresenceLog";
import type { HubInstanceFeed, DirOwner, Instances } from "../instances";
import { instancesEvents } from "../instances/api/handlers/events";
import type { Cloner } from "../instances/cloner";
import { refreshDaemonUnits } from "../instances/daemonrefresh";
import { noInstances } from "../instances/noinstances";
import type { AdoptDir } from "../instances/ownedir";
import type { PlatformDriver } from "../platform/driver";
import type { ServeLimits } from "../serve";
import { BackgroundSessions } from "../sessions";
import type { BackgroundPlatform, ProcessReader } from "../sessions";
import { processTreeRoute } from "../sessions/api/handlers/processtree";
import { sessionsStream } from "../sessions/api/handlers/stream";
import { NodeHeartbeat } from "../sessions/NodeHeartbeat";
import { ProcessTreeHub } from "../sessions/ProcessTreeHub";
import { SessionsStore } from "../sessions/SessionsStore";
import { LOCAL_HOST } from "../shared/hostid";
import { Lifecycle } from "../shared/Lifecycle";
import { MessageBus } from "../shared/MessageBus";
import type { Presence } from "../shared/presence";
import type { Timers } from "../shared/timers";
import { TimersScheduler } from "../shared/TimersScheduler";
import type { NodeSshOptions } from "../ssh/node/types";
import type { Updater } from "../updates";
import { NodeService } from "../updates/NodeService";
import { loadWebFiles } from "../web/files";
import { staticHandler } from "../web/static";
import { authParts, buildUserAuth } from "./auth";
import type { AuthParts } from "./auth";
import { instanceCloner } from "./cloner";
import { hubInstanceFeed } from "./feeds";
import { forwardingRouter, hostAdminRouter } from "./forwarding";
import {
  buildHostClients,
  createWatchers,
  endRestartingOnSettle,
  hostClientFactory,
  listenHubConsumers,
  presenceLogger,
} from "./hosts";
import { pushParts } from "./push";
import type { PushParts } from "./push";
import { replaced } from "./replace";
import { hostRouteObjects } from "./routes";
import { sessionsParts } from "./sessions";
import type { SessionsParts } from "./sessions";
import { announceOnline, createHubSsh, localSshParts, sshHubRouter } from "./ssh";
import type { HubSsh, LocalSshParts } from "./ssh";
import { createHubSudo } from "./sudo";
import type { HubSudo } from "./sudo";
import { loadUpdateState, updatesParts } from "./updates";
import type { UpdatesParts, UpdateState } from "./updates";

export interface HubDeps {
  /** The parts that differ by operating system. The entry point of the platform builds it. */
  driver: PlatformDriver;
  oidc?: OidcClient;
  verify?: JwtVerifier;
  peer?: PeerResolver;
  cliVerify?: JwtVerifier;
  limits?: ServeLimits;
  watcher?: { sleep?: (ms: number) => Promise<void>; random?: () => number };
  /**
   * The timers of the beat loop, of the process watches, and of the poll and the watch window of the session index.
   * Default: real timers.
   */
  watchTimers?: Timers;
  /** The top folder for the SSH sockets and grant files of the host `local`. Default: `/run/claude-rc-ssh`, or the account's runtime folder in user scope. Tests give a temporary folder. */
  sshDir?: string;
  /** Puts the `ssh-access` skill into a home. Tests give one, because the default writes into a real home. */
  deploySkill?: NodeSshOptions["deploySkill"];
  /** For tests: the timers of the instance feed (its poll, watch window and beat loop). */
  feedTimers?: Timers;
  // For tests: the time limits of the host routes and the keepalive interval of the streams.
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepaliveMs?: number;
  /**
   * For tests: the timers of the keepalive of the browser streams, also of the hub stream `/api/events`. Default: real
   * timers.
   */
  streamTimers?: Timers;
  /** Replaces the owner change of a new folder. */
  adoptDir?: AdoptDir;
}

/** What a hub reads before its objects are made. A test hub can have no hub key and no update state. */
export interface LoadedHub extends UpdateState {
  cfg: Config;
  deps: HubDeps;
  files: Awaited<ReturnType<typeof loadWebFiles>>;
  dirOwner: DirOwner | undefined;
  hubKey: HubKey | undefined;
  hosts: HostRegistry;
  /** The bus of the hub. `loadHub` makes it first, because the registry and the update record publish on it. */
  bus: HubBus;
  /** The parts that `loadHub` makes before it writes anything, because making them can refuse the start. */
  early?: Pick<HubParts, "userAuth" | "instances" | "cloner">;
}

interface PresenceSource {
  list(): Presence[];
}

export const NO_PRESENCE: PresenceSource = { list: () => [] };

type HubLifecycle = ReturnType<typeof hubLifecycle>;

export interface HubParts extends AuthParts, PushParts, UpdatesParts, SessionsParts, LocalSshParts {
  app: Hono;
  lifecycle: HubLifecycle;
  /** The instance backend of the driver. */
  instances: Instances;
  staticHandler: MiddlewareHandler | undefined;
  cloner: Cloner | undefined;
  backgroundPlatform: BackgroundPlatform | undefined;
  processReader: ProcessReader;
  /** Missing: no node reports, so the hosts have no presence. */
  presence: PresenceSource | undefined;
  sessionsStore: SessionsStore;
  /** The one reader of the background sessions, shared by the feed and the routes. */
  background: BackgroundSessions;
  instanceFeed: HubInstanceFeed;
  /** The beat of the nodes while a sessions stream is open. */
  beatLoop: Pick<NodeHeartbeat, "watched" | "stop">;
  /** The process trees that browsers watch. */
  processTrees: ProcessTreeHub;
  hubSsh: HubSsh | undefined;
  hubSudo: HubSudo | undefined;
  watchers: NodeWatcherFleet | undefined;
  offRecord: () => void;
  /** The bus of the hub: what the nodes and the hub's own parts report. */
  bus: HubBus;
  /** Ends the subscriptions of the consumers of the bus, then closes the bus. */
  offBus: () => void;
}

async function loadHubWebFiles() {
  const files = await loadWebFiles();

  if (!files.has("/index.html"))
    console.warn("warning: web UI not built (no embedded files and no web/dist); API only");

  return files;
}

function warnOnPlainHttpIssuer(cfg: Config): void {
  if (cfg.userAuth?.mode === "oidc" && cfg.userAuth.oidc.issuer.startsWith("http:")) {
    console.warn(
      "warning: user_auth.oidc.issuer uses plain http; ID tokens are not signature-verified, so a network attacker could forge logins. Use https in production.",
    );
  }
}

function announceTrustedNetwork(cfg: Config): void {
  if (cfg.userAuth?.mode !== "trusted-network") return;
  console.warn(
    `warning: user_auth.mode = "trusted-network": no login. Every request from ${cfg.userAuth.trustedPeers.join(", ")} acts as admin. Requests through a proxy are refused. Open ${cfg.publicUrl}`,
  );
}

/** The backend of the hub's own instances: the one of the driver, or an empty one when the hub runs no sessions. */
const ownInstances = (cfg: Config, driver: PlatformDriver): Instances =>
  isHubOnly(cfg) ? noInstances : driver.instances();

/**
 * The cloner of the hub's own instances. A hub that runs no sessions has none. It throws when the driver can run
 * commands as a user but cannot trust a folder: that stops the start.
 */
const ownCloner = (cfg: Config, driver: PlatformDriver, instances: Instances): Cloner | undefined =>
  isHubOnly(cfg) ? undefined : instanceCloner(cfg, instances, driver.identityFor);

function refusingParts(cfg: Config, deps: HubDeps): NonNullable<LoadedHub["early"]> {
  const userAuth = buildUserAuth(cfg, deps);
  const instances = ownInstances(cfg, deps.driver);
  const cloner = ownCloner(cfg, deps.driver, instances);

  return { userAuth, instances, cloner };
}

export async function loadHub(cfg: Config, deps: HubDeps): Promise<LoadedHub> {
  const hubKey = await loadOrCreateHubKey(cfg.stateDir);
  console.log(`hub key ${hubKey.kid} public_key=${hubKey.publicKey}`);
  const files = await loadHubWebFiles();
  warnOnPlainHttpIssuer(cfg);
  announceTrustedNetwork(cfg);
  const dirOwner = await deps.driver.dirOwner();
  // Each of these can refuse the configuration. A refused start must not settle a running update.
  const early = refusingParts(cfg, deps);
  // Forwarded headers are not consulted: the secure-cookie decision comes from public_url (https: => Secure).
  const bus = new MessageBus<HubTopics>();
  const hosts = await HostRegistry.load({
    stateDir: cfg.stateDir,
    hosts: cfg.hosts,
    clients: buildHostClients(cfg, hubKey),
    makeClient: hostClientFactory(hubKey),
    bus,
  });

  return { cfg, deps, files, dirOwner, hubKey, hosts, bus, early, ...(await loadUpdateState(cfg, bus)) };
}

type DriverParts = Pick<HubParts, "instances" | "cloner" | "backgroundPlatform" | "processReader">;

function driverParts({ cfg, deps }: LoadedHub, replace: Partial<HubParts>): DriverParts {
  const { driver } = deps;
  const instances = replaced(replace, "instances", () => ownInstances(cfg, driver));

  return {
    instances,
    cloner: replaced(replace, "cloner", () => ownCloner(cfg, driver, instances)),
    backgroundPlatform: replaced(replace, "backgroundPlatform", () => driver.backgroundPlatform?.()),
    processReader: replaced(replace, "processReader", () => driver.processReader()),
  };
}

type ListParts = SessionsParts &
  Pick<HubParts, "presence" | "sessionsStore" | "background" | "instanceFeed" | "beatLoop" | "processTrees">;

/** The process trees of the browsers. They beat the local watches. The samples come back on the hub bus. */
function treeHub(
  { deps, hosts }: LoadedHub,
  made: { presence: PresenceSource; bus: HubBus; local: SessionsParts["processWatches"] },
  replace: Partial<HubParts>,
): ProcessTreeHub {
  const timers = deps.watchTimers ? { timers: deps.watchTimers } : {};

  return replaced(replace, "processTrees", () => new ProcessTreeHub({ registry: hosts, ...made, ...timers }));
}

/** One catalog, one index and one store for the whole hub, the instance feed and the beat loop. Nothing is started. */
function listParts(
  loaded: LoadedHub,
  made: { instances: Instances; processReader: ProcessReader; presence: PresenceSource | undefined; bus: HubBus },
  replace: Partial<HubParts>,
): ListParts {
  const { cfg, deps, hosts } = loaded;
  const { instances, presence, bus } = made;
  const seen = presence ?? NO_PRESENCE;
  const localName = isHubOnly(cfg) ? undefined : cfg.name;
  const sessionsStore = replaced(
    replace,
    "sessionsStore",
    () => new SessionsStore({ localName, registry: hosts, presence: seen, bus }),
  );
  // The hub's own index, process watches and instance index publish on the hub bus with the host `local`.
  const localSink = hostScoped(bus, LOCAL_HOST);
  const sessions = sessionsParts(
    {
      cfg,
      instances,
      processReader: made.processReader,
      sink: localSink,
      // The beat loop beats the hub's own index through the hub bus, as a node route does through the node bus.
      beats: bus.on("sessions.watch"),
      beat: () => {
        bus.publish("sessions.watch", {});
      },
      ...(deps.watchTimers
        ? { watchTimers: deps.watchTimers, pollScheduler: new TimersScheduler(deps.watchTimers) }
        : {}),
    },
    replace,
  );
  const background = replaced(replace, "background", () => new BackgroundSessions(instances));
  const instanceFeed = replaced(replace, "instanceFeed", () =>
    hubInstanceFeed({
      localName,
      registry: hosts,
      presence: seen,
      bus,
      instances,
      background,
      sink: localSink,
      ...(deps.feedTimers ? { timers: deps.feedTimers } : {}),
    }),
  );
  // Built here, so that stop() can end it: a stream still open at stop keeps it running.
  const scheduler = deps.watchTimers ? { scheduler: new TimersScheduler(deps.watchTimers) } : {};
  const beatLoop = replaced(
    replace,
    "beatLoop",
    () => new NodeHeartbeat({ registry: hosts, presence: seen, bus, local: sessions.sessionWatch, ...scheduler }),
  );

  const processTrees = treeHub(loaded, { presence: seen, bus, local: sessions.processWatches }, replace);

  return { ...sessions, presence, sessionsStore, background, instanceFeed, beatLoop, processTrees };
}

type ServiceParts = LocalSshParts & PushParts & Pick<HubParts, "hubSsh" | "hubSudo">;

/** Push, the SSH of the host `local`, SSH delegation and sudo approval. */
function serviceParts(
  loaded: LoadedHub,
  made: { instances: Instances; bus: HubBus },
  replace: Partial<HubParts>,
): ServiceParts {
  const { cfg, deps, hosts } = loaded;
  const { push } = pushParts(cfg, replace);
  const local = localSshParts({ cfg, deps, ...made }, replace);
  const lister = new NodeInstanceLister(hosts, () => local.localSsh.instances.list());
  const wiring = push && { cfg, hosts, push, lister, runSsh: deps.driver.maintenanceSsh, ...local };

  return {
    ...local,
    push,
    hubSsh: replaced(replace, "hubSsh", () => wiring && createHubSsh(wiring)),
    hubSudo: replaced(replace, "hubSudo", () => wiring && createHubSudo(wiring)),
  };
}

type WatcherParts = Pick<HubParts, "watchers" | "offRecord" | "offBus">;

type WatcherInput = ListParts & ServiceParts & UpdatesParts & { bus: HubBus; presenceLog: PresenceLog };

/** The consumers of what the nodes and the hub's own parts report listen on the bus. */
function busConsumers(parts: WatcherInput): () => void {
  const { bus, hubSsh, hubSudo, sessionsStore, instanceFeed, processTrees, writeStep, presenceLog } = parts;
  const off = listenHubConsumers(bus, {
    writeStep,
    presenceLog,
    store: sessionsStore,
    feed: instanceFeed,
    trees: processTrees,
    ssh: hubSsh?.service,
    sudo: hubSudo?.service,
    sudoChanges: hubSudo?.changes,
  });

  return () => {
    off();
    bus.close();
  };
}

function watcherParts(
  { deps, hosts, record, updateLog }: LoadedHub,
  parts: WatcherInput,
  replace: Partial<HubParts>,
): WatcherParts {
  const { hubSsh, hubSudo, bus } = parts;
  const watchers = replaced(replace, "watchers", () => {
    if (!hubSsh || !hubSudo || !updateLog) return undefined;

    return createWatchers({ hosts, updateLog, bus, watcher: deps.watcher });
  });
  const offRecord = replaced(replace, "offRecord", () =>
    record && watchers ? endRestartingOnSettle(bus, watchers) : () => {},
  );
  const offBus = replaced(replace, "offBus", () => busConsumers(parts));

  return { watchers, offRecord, offBus };
}

/** The parts of a hub that its lifecycle starts and stops. */
export interface HubLifecycleParts {
  sessionIndex: { start(): void; stop(): void };
  instanceFeed: { start(): void; stop(): void };
  watchers: { start(): void; stop(): void } | undefined;
  /** Fills the cache of the latest release. */
  releaseLookup: () => Promise<unknown>;
  localSsh: { start(): Promise<void>; stop(): Promise<void> };
  daemonRefresh: () => Promise<unknown>;
  announceLocal: () => void;
  hubSsh: { stop(): void } | undefined;
  hubSudo: { start(): Promise<void>; stop(): void } | undefined;
  offRecord: () => void;
  offBus: () => void;
  stopping: { abort(): void };
  beatLoop: { stop(): void };
  processTrees: { stop(): void };
  processWatches: { stop(): void };
  sessionsStore: { stop(): void };
  /** Its background work goes on after a restart. */
  update: Pick<Updater, "background"> | undefined;
}

const START_ORDER = [
  "sessionIndex",
  "instanceFeed",
  "watchers",
  "releaseLookup",
  "localSsh",
  "hubSudo",
  "daemonRefresh",
  "announceLocal",
  "updateChecks",
] as const;

const STOP_ORDER = [
  "hubSsh",
  "hubSudo",
  "localSsh",
  "offRecord",
  "updateChecks",
  "stopping",
  "watchers",
  "beatLoop",
  "processTrees",
  "processWatches",
  "instanceFeed",
  "sessionIndex",
  "sessionsStore",
  "offBus",
] as const;

export function hubLifecycle(parts: HubLifecycleParts) {
  const { sessionIndex, instanceFeed, watchers, localSsh } = parts;
  let daemonRefresh: Promise<unknown> = Promise.resolve();
  const stopOf = (part: { stop(): void } | undefined) => ({ stop: () => part?.stop() });
  const startAndStop = (part: { start(): void; stop(): void } | undefined) => ({
    start: () => part?.start(),
    ...stopOf(part),
  });

  return new Lifecycle({
    parts: {
      sessionIndex: startAndStop(sessionIndex),
      instanceFeed: startAndStop(instanceFeed),
      watchers: startAndStop(watchers),
      // The start does not wait for the lookup, so the first host list after a start can already know a stale hub.
      releaseLookup: { start: () => void parts.releaseLookup().catch(() => {}) },
      // The folders of the instances that opted in get their sockets, and the broker gets the targets of `local`.
      localSsh: {
        start: () => localSsh.start(),
        // It resets the grant routes of `local`, then closes the control sockets. It waits for the refresh of the
        // daemon units first, which never rejects.
        stop: () => void daemonRefresh.then(() => localSsh.stop()).catch(() => {}),
      },
      // The hub is a host with instances too. A daemon unit with an older text gets the text of today, in the background.
      daemonRefresh: {
        start: () => {
          daemonRefresh = parts.daemonRefresh();
        },
      },
      announceLocal: { start: parts.announceLocal },
      hubSsh: stopOf(parts.hubSsh),
      hubSudo: {
        // The start does not wait for the nodes to answer: an offline node is asked again when it comes online.
        start: () => void parts.hubSudo?.start().catch(() => {}),
        ...stopOf(parts.hubSudo),
      },
      offRecord: { stop: parts.offRecord },
      offBus: { stop: parts.offBus },
      stopping: {
        stop: () => {
          parts.stopping.abort();
        },
      },
      beatLoop: stopOf(parts.beatLoop),
      processTrees: stopOf(parts.processTrees),
      processWatches: stopOf(parts.processWatches),
      sessionsStore: stopOf(parts.sessionsStore),
      updateChecks: {
        start: () => parts.update?.background?.start?.(),
        stop: () => parts.update?.background?.stop?.(),
      },
    },
    startOrder: START_ORDER,
    stopOrder: STOP_ORDER,
  });
}

type Assembled = Omit<HubParts, "app" | "lifecycle">;

/** The indexes of the hub's own sessions and instances. A hub that runs no sessions starts no poll for them. */
function ownIndexes(cfg: Config, { sessionIndex, instanceFeed }: Assembled) {
  if (!isHubOnly(cfg)) return { sessionIndex, instanceFeed };
  const unstarted = (part: { stop(): void }) => ({
    start: () => {},
    stop: () => {
      part.stop();
    },
  });

  return { sessionIndex: unstarted(sessionIndex), instanceFeed: unstarted(instanceFeed) };
}

function lifecycleOf(cfg: Config, parts: Assembled): HubLifecycle {
  const { localSsh, hubSsh, latest, instances } = parts;

  return hubLifecycle({
    ...parts,
    ...ownIndexes(cfg, parts),
    releaseLookup: () => latest?.get() ?? Promise.resolve(),
    daemonRefresh: () => refreshDaemonUnits(instances),
    announceLocal: () => {
      if (localSsh.client && hubSsh) announceOnline(hubSsh.service, LOCAL_HOST);
    },
  });
}

/** The API of this machine, the host `local`. On a hub that runs no sessions, it is only the version and the update. */
function localApi({ cfg, deps, dirOwner }: LoadedHub, parts: Assembled): Hono {
  const { localSsh, update, clientVersions, cloner, instanceFeed } = parts;
  if (isHubOnly(cfg)) return hubOnlyApi(new NodeService({ name: cfg.name, clone: false, update }));
  const node = new NodeService({ name: cfg.name, clone: cloner !== undefined, update, clientVersions });
  const routes = hostRouteObjects({
    cfg,
    instances: localSsh.instances,
    background: parts.background,
    cloner,
    backgroundPlatform: parts.backgroundPlatform,
    run: deps.driver.run,
  });

  return instanceApi({
    cfg,
    instances: localSsh.instances,
    node,
    dirOwner,
    sessions: parts.catalog,
    sessionIndex: parts.sessionIndex,
    instanceFeed,
    cloner,
    adoptDir: deps.adoptDir,
    sshUsable: localSsh.sshUsable,
    routes,
  });
}

/** The host routes, with the API of this machine as the host `local`. */
function hubForwarding(loaded: LoadedHub, parts: Assembled) {
  const { cfg, deps, hosts } = loaded;
  const { latest, tracking, sessionsStore } = parts;

  return forwardingRouter({
    cfg,
    local: localApi(loaded, parts),
    registry: hosts,
    probeTimeoutMs: deps.probeTimeoutMs,
    requestTimeoutMs: deps.requestTimeoutMs,
    latest,
    updates: tracking,
    sessionsAvailable: (host) => sessionsStore.available(host),
  });
}

/** Mounts the routes of a hub on the parts that were made for it. */
function hubApp(loaded: LoadedHub, parts: Assembled): Hono {
  const { cfg, deps, hosts, record, history, updateLog } = loaded;
  const { cli, sessionsStore, beatLoop, instanceFeed, hubSsh, bus } = parts;
  const keepalive = {
    ...(deps.keepaliveMs ? { keepaliveMs: deps.keepaliveMs } : {}),
    ...(deps.streamTimers ? { timers: deps.streamTimers } : {}),
  };
  // Each stream reads the answer of its store and takes the changes of the store from the hub bus.
  const sessions = {
    answer: () => sessionsStore.answer(),
    changes: bus.on("sessions.change"),
  };
  const instances = {
    answer: () => instanceFeed.store.answer(),
    changes: bus.on("instances.change"),
  };

  return createApp({
    ...parts,
    cfg,
    registry: hosts,
    record,
    history,
    updateLog,
    forwarding: hubForwarding(loaded, parts),
    hostAdmin: cli && hostAdminRouter({ registry: hosts, makeClient: cli.makeClient }),
    // While a sessions stream is open, the beat loop tells every node, and the local index, that somebody watches.
    sessionsEvents: sessionsStream({ store: sessions, watched: beatLoop.watched, ...keepalive }),
    instancesEvents: instancesEvents({ store: instances, watched: instanceFeed.viewers.watched, ...keepalive }),
    ssh: hubSsh && sshHubRouter({ ssh: hubSsh, registry: hosts, user: userNameOf }),
    sudo: parts.hubSudo?.service,
    sudoChanges: parts.hubSudo?.changes,
    processTreeEvents: processTreeRoute({ trees: parts.processTrees, hosts, ...keepalive }),
    userName: userNameOf,
  });
}

function hubAuthParts({ cfg, deps, hubKey }: LoadedHub, replace: Partial<HubParts>): AuthParts {
  const makeClient = (hostConfig: HostConfig) => {
    if (!hubKey) throw new Error("a hub without a key makes no host client");

    return hostClientFactory(hubKey)(hostConfig);
  };

  return authParts({ cfg, deps, hubKey, makeClient }, replace);
}

/** Creates the objects of a hub and connects them. It starts nothing. */
export function assembleHub(loaded: LoadedHub, given: Partial<HubParts> = {}): HubParts {
  const replace: Partial<HubParts> = { ...loaded.early, ...given };
  const { deps, hosts, record, updateLog, history } = loaded;
  // First, so that a configuration without `user_auth` stops the start before any other part is made.
  const auth = hubAuthParts(loaded, replace);
  const driven = driverParts(loaded, replace);
  // Made by loadHub, because the registry and the update record publish on it.
  const { bus } = loaded;
  const presenceList = new PresenceList();
  const presence = replaced(replace, "presence", () => presenceList);
  const presenceLog = new PresenceLog(
    presenceLogger((line, level) => {
      console[level](line);
    }),
  );
  const lists = listParts(
    loaded,
    { instances: driven.instances, processReader: driven.processReader, presence, bus },
    replace,
  );
  const services = serviceParts(loaded, { instances: driven.instances, bus }, replace);
  const updates = updatesParts(
    {
      driver: deps.driver,
      registry: hosts,
      presence,
      bus,
      record,
      updateLog,
      history,
      probeTimeoutMs: deps.probeTimeoutMs,
      keepaliveMs: deps.keepaliveMs,
      streamTimers: deps.streamTimers,
      localSink: hostScoped(bus, LOCAL_HOST),
    },
    replace,
  );

  const watched = watcherParts(loaded, { ...lists, ...services, ...updates, bus, presenceLog }, replace);
  if (watched.watchers) presenceList.attach(watched.watchers);
  const web = replaced(replace, "staticHandler", () => staticHandler(loaded.files));
  const parts: Assembled = {
    ...driven,
    ...lists,
    ...services,
    ...updates,
    ...watched,
    ...auth,
    bus,
    staticHandler: web,
  };

  return { ...parts, app: hubApp(loaded, parts), lifecycle: lifecycleOf(loaded.cfg, parts) };
}
