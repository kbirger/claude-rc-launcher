// Builds a node or a hub for a test with the wiring functions of production. The test gives the parts that differ.
import type { Hono, MiddlewareHandler } from "hono";
import { NEVER } from "rxjs";
import type { Observable, SchedulerLike } from "rxjs";
import { instanceApi } from "../src/app";
import type { CliDeps, InstanceApiDeps } from "../src/app";
import type { UserAuthStrategy } from "../src/auth/user";
import type { Config } from "../src/config/parse";
import { hubInstanceFeed, nodeInstanceFeed } from "../src/dependency-injection/feeds";
import type { HubFeedDeps, NodeFeedDeps } from "../src/dependency-injection/feeds";
import { assembleHub } from "../src/dependency-injection/hub";
import type { HubParts, LoadedHub } from "../src/dependency-injection/hub";
import { assembleNode } from "../src/dependency-injection/node";
import type { LoadedNode, NodeParts } from "../src/dependency-injection/node";
import { hostRouteObjects } from "../src/dependency-injection/routes";
import { sessionCatalogFor } from "../src/dependency-injection/sessions";
import type { HostClient } from "../src/hosts/client";
import { HostRegistry } from "../src/hosts/HostRegistry";
import { hostScoped } from "../src/hosts/hubTopics";
import type { HubBus, HubTopics } from "../src/hosts/hubTopics";
import type { NodeStreamState } from "../src/hosts/NodeStreamState";
import type { NodeInstanceFeed, HubInstanceFeed, Instances } from "../src/instances";
import type { Cloner } from "../src/instances/cloner";
import type { DirOwner } from "../src/instances/folders";
import { InstanceIndex } from "../src/instances/InstanceIndex";
import type { AdoptDir } from "../src/instances/ownedir";
import type { PlatformDriver } from "../src/platform/driver";
import type { PushService } from "../src/push/PushService";
import { BackgroundSessions } from "../src/sessions";
import type { BackgroundPlatform } from "../src/sessions";
import { permissionsApi } from "../src/sessions/api/permissions";
import type { PermissionsApiDeps } from "../src/sessions/api/permissions";
import { sessionApi } from "../src/sessions/api/session";
import { NameMemory } from "../src/sessions/NameMemory";
import { RuleEditor } from "../src/sessions/RuleEditor";
import type { RuleEditorDeps } from "../src/sessions/RuleEditor";
import { SessionBackground } from "../src/sessions/SessionBackground";
import type { SessionBackgroundDeps } from "../src/sessions/SessionBackground";
import { SessionCatalog } from "../src/sessions/SessionCatalog";
import type { SessionCatalogOptions } from "../src/sessions/SessionCatalog";
import { SessionChains } from "../src/sessions/SessionChains";
import { SessionIndex } from "../src/sessions/SessionIndex";
import type { SessionIndexOptions } from "../src/sessions/SessionIndex";
import type { SessionsStore } from "../src/sessions/SessionsStore";
import { diskTranscriptFs } from "../src/sessions/transcriptfs";
import { MessageBus } from "../src/shared/MessageBus";
import type { Presence } from "../src/shared/presence";
import { bunRunner } from "../src/shared/runner";
import type { Runner } from "../src/shared/runner";
import type { Timers } from "../src/shared/timers";
import type { GrantStore } from "../src/ssh/hub/GrantStore";
import type { SshKeys } from "../src/ssh/hub/SshKeys";
import type { SshService } from "../src/ssh/hub/SshService";
import type { SshManagedRoutes, SshNodeOptions } from "../src/ssh/node/types";
import type { TargetStore } from "../src/ssh/TargetStore";
import { SudoChangeService } from "../src/sudo/hub/SudoChangeService";
import { SudoDeviceStore } from "../src/sudo/hub/SudoDeviceStore";
import type { SudoService } from "../src/sudo/hub/SudoService";
import type { SudoNodeOptions } from "../src/sudo/node/types";
import type { ClientVersionsLookup, DefinitionStatus, Updater } from "../src/updates";
import type { createLatestRelease } from "../src/updates/latest";
import { NodeService } from "../src/updates/NodeService";
import type { createReleaseList } from "../src/updates/releaselist";
import type { UpdateHistory } from "../src/updates/UpdateHistory";
import type { UpdateLog } from "../src/updates/UpdateLog";
import type { UpdateRecord } from "../src/updates/UpdateRecord";
import { noCommands, noMaintenanceSsh, noProcesses } from "./fakemachine";

/** What a test builds a node from. */
export interface NodeAppDeps {
  cfg: Config;
  instances: Instances;
  auth: MiddlewareHandler;
  dirOwner?: DirOwner;
  update?: Updater;
  cloner?: Cloner;
  clientVersions?: ClientVersionsLookup;
  events?: NodeStreamState;
  keepaliveMs?: number;
  definition?: () => DefinitionStatus | undefined;
  /** The clock of the poll and of the watch window of the indexes. Default: systemScheduler. */
  pollScheduler?: SchedulerLike;
  watchTimers?: Timers;
  /** The timers of the keepalive of the event stream. Default: real timers. */
  streamTimers?: Timers;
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
  processWatches?: NodeParts["processWatches"];
}

const replacedOnly = (): never => {
  throw new Error("a test node replaces every part of the driver");
};

/** Every factory of a test node is a replacement, so the driver is never called. Its runners run nothing. */
const noDriver: PlatformDriver = {
  instances: replacedOnly,
  updater: replacedOnly,
  clientVersions: replacedOnly,
  ssh: replacedOnly,
  processReader: replacedOnly,
  dirOwner: replacedOnly,
  run: noCommands,
  maintenanceSsh: noMaintenanceSsh,
};

/** The arguments of `assembleNode` for a test node. */
export function testNodeInput(options: NodeAppDeps): { loaded: LoadedNode; replace: Partial<NodeParts> } {
  const { cfg, auth, dirOwner, instances, events, sessions, ssh, sudo, sshManaged } = options;
  const { pollScheduler, watchTimers, streamTimers, keepaliveMs } = options;
  const loaded: LoadedNode = {
    cfg,
    auth,
    dirOwner,
    cert: { certPem: "", keyPem: "", fingerprintSha256: "" },
    deps: { driver: noDriver, pollScheduler, watchTimers, streamTimers, keepaliveMs },
  };
  const replace: Partial<NodeParts> = {
    instances,
    events,
    sshNode: {
      instances,
      ssh,
      sudo,
      sshManaged,
      sshUsable: options.sshUsable,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    },
    update: options.update,
    cloner: options.cloner,
    clientVersions: options.clientVersions,
    definition: options.definition,
    backgroundPlatform: options.backgroundPlatform,
    processReader: noProcesses,
    ...(sessions ? { catalog: sessions } : {}),
    ...(options.processWatches ? { processWatches: options.processWatches } : {}),
  };

  return { loaded, replace };
}

/** The API of a test node, with a started session index and instance feed. */
export function testNodeApp(options: NodeAppDeps): Hono {
  const { loaded, replace } = testNodeInput(options);
  const parts = assembleNode(loaded, replace);
  parts.sessionIndex.start();
  parts.instanceFeed?.start();

  return parts.app;
}

/** `instanceApi` for a test. A missing catalog, index, node service or route object is a real one that is not started. */
export function testInstanceApi(
  options: Omit<InstanceApiDeps, "node" | "sessions" | "sessionIndex" | "routes"> &
    Partial<Pick<InstanceApiDeps, "node" | "sessions" | "sessionIndex">> & { backgroundPlatform?: BackgroundPlatform },
): Hono {
  const { cfg, instances, cloner, backgroundPlatform } = options;
  const sessions = options.sessions ?? sessionCatalogFor(cfg);
  const background = new BackgroundSessions(instances);

  return instanceApi({
    ...options,
    sessions,
    sessionIndex: options.sessionIndex ?? testSessionIndex({ instances, catalog: sessions }),
    node: options.node ?? new NodeService({ name: cfg.name, clone: cloner !== undefined }),
    routes: hostRouteObjects({ cfg, instances, background, cloner, backgroundPlatform, run: noCommands }),
  });
}

/** What a test of the session routes gives. The catalog options and the parts of the background starts. */
export interface SessionRouteDeps extends TestCatalogOptions, Omit<SessionBackgroundDeps, "platform" | "run"> {
  sessions?: SessionCatalog;
  run?: Runner;
  backgroundPlatform?: BackgroundPlatform;
}

/** The session routes of one instance, with a real catalog and a real background service. */
export function testSessionApi(deps: SessionRouteDeps) {
  const run = deps.run ?? bunRunner;
  const background = new SessionBackground({
    instances: deps.instances,
    platform: deps.backgroundPlatform,
    run,
    background: deps.background,
    stop: deps.stop,
    log: deps.log,
  });

  return sessionApi({ instances: deps.instances, catalog: deps.sessions ?? testCatalog(deps), background, run });
}

/** The permission routes of one instance, with a real rule editor. */
export function testPermissionsApi(
  deps: Pick<PermissionsApiDeps, "instances" | "sessions" | "isRoot"> & Partial<RuleEditorDeps>,
) {
  const { instances, sessions, isRoot, nudge } = deps;
  const log =
    deps.log ??
    ((line: string) => {
      console.log(line);
    });
  const editor = new RuleEditor({ log, nudge });

  return permissionsApi({ instances, sessions, editor, ...(isRoot ? { isRoot } : {}) });
}

/** What a test builds a hub from. */
export interface HubAppDeps {
  cfg: Config;
  /** The instances of the host `local`. */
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
  /** The hub bus. A test that gives its own record or log gives the bus that they publish on. */
  bus?: HubBus;
  stopSignal?: AbortSignal;
  history?: UpdateHistory;
  updateLog?: UpdateLog;
  /** The presence list. Its changes go on `bus` as `host.presence`. */
  presence?: { list(): Presence[] };
  keepaliveMs?: number;
  sessions?: SessionCatalog;
  /** A given index and feed are started by the test, not here. */
  sessionIndex?: SessionIndex;
  sessionsStore?: SessionsStore;
  instanceFeed?: HubInstanceFeed;
  backgroundPlatform?: BackgroundPlatform;
  sshUsable: () => Promise<boolean>;
  watchTimers?: Timers;
  beatLoop?: HubParts["beatLoop"];
  push?: PushService;
  ssh?: { service: SshService; keys: SshKeys; targets: TargetStore; grants: GrantStore; local?: boolean };
  sudo?: SudoService;
  /** The device changes of the hub's sudo. Without it, a service with no hosts whose store is never read. */
  sudoChanges?: SudoChangeService;
}

/** A change service that knows no host: every change is refused and nothing is written. */
function idleSudoChanges(): SudoChangeService {
  return new SudoChangeService({
    store: new SudoDeviceStore("/nonexistent/test-hub/sudo"),
    client: () => undefined,
    hostIds: () => [],
    approvals: { addChange: () => {}, endChange: () => {} },
    audit: () => {},
  });
}

const nothing = () => {};

/** The SSH and sudo parts of a test hub: only what the test gives. */
function testServices(options: HubAppDeps): Partial<HubParts> {
  const { instances, sshUsable, push, ssh, sudo } = options;

  return {
    push,
    localSsh: { instances, sshUsable, start: () => Promise.resolve(), stop: () => Promise.resolve() },
    hubSsh: ssh && { ...ssh, stop: nothing },
    hubSudo: sudo && {
      service: sudo,
      changes: options.sudoChanges ?? idleSudoChanges(),
      start: () => Promise.resolve(),
      stop: nothing,
    },
    watchers: undefined,
  };
}

function testReplacements(options: HubAppDeps): Partial<HubParts> {
  const { sessions, sessionIndex, sessionsStore, instanceFeed, beatLoop, stopSignal } = options;

  return {
    ...testServices(options),
    instances: options.instances,
    userAuth: options.userAuth,
    cli: options.cli,
    staticHandler: options.staticHandler,
    cloner: options.cloner,
    backgroundPlatform: options.backgroundPlatform,
    processReader: noProcesses,
    presence: options.presence,
    update: options.update,
    clientVersions: options.clientVersions,
    latest: options.latest,
    releaseList: options.releaseList,
    stopping: { signal: stopSignal, abort: nothing },
    ...(sessions ? { catalog: sessions } : {}),
    ...(sessionIndex ? { sessionIndex } : {}),
    ...(sessionsStore ? { sessionsStore } : {}),
    ...(instanceFeed ? { instanceFeed } : {}),
    ...(beatLoop ? { beatLoop } : {}),
  };
}

/** The API of a test hub. It starts the session index and the instance feed that it built. */
export function testHubApp(options: HubAppDeps): Hono {
  const { cfg, dirOwner, updates, history, updateLog, watchTimers } = options;
  const { probeTimeoutMs, requestTimeoutMs, keepaliveMs, adoptDir } = options;
  const loaded: LoadedHub = {
    cfg,
    dirOwner,
    files: new Map(),
    hubKey: undefined,
    hosts: options.hosts ?? HostRegistry.memory(cfg.hosts, options.hostClients ?? new Map<string, HostClient>()),
    bus: options.bus ?? new MessageBus<HubTopics>(),
    record: updates,
    history,
    updateLog,
    deps: {
      driver: noDriver,
      watchTimers,
      feedTimers: watchTimers,
      probeTimeoutMs,
      requestTimeoutMs,
      keepaliveMs,
      adoptDir,
    },
  };
  const parts = assembleHub(loaded, testReplacements(options));
  if (!options.sessionIndex) parts.sessionIndex.start();
  if (!options.instanceFeed) parts.instanceFeed.start();

  return parts.app;
}

/** What a test of the catalog gives. The files of the chains and of the names are optional, as in a node without a state folder. */
export type TestCatalogOptions = Omit<SessionCatalogOptions, "chains" | "nameMemory"> &
  Partial<Pick<SessionCatalogOptions, "chains" | "nameMemory">> & { chainFile?: string; nameFile?: string };

/** A real catalog with its helpers, as the wiring makes it. */
export function testCatalog(options: TestCatalogOptions = {}): SessionCatalog {
  const { chainFile, nameFile, ...rest } = options;
  const fs = rest.fs ?? diskTranscriptFs;
  const memory = new NameMemory(nameFile);
  memory.useFs(fs);

  return new SessionCatalog({ chains: new SessionChains(chainFile), nameMemory: memory, ...rest });
}

/** A session index with the poll of production. Without `beats`, nobody ever watches it. */
export function testSessionIndex(
  options: Omit<SessionIndexOptions, "beats"> & { beats?: Observable<unknown> },
): SessionIndex {
  return new SessionIndex({ ...options, beats: options.beats ?? NEVER });
}

type InstanceIndexOptions = ConstructorParameters<typeof InstanceIndex>[0];

/** An instance index with the poll of production. Without `beats`, nobody ever watches it. */
export function testInstanceIndex(
  options: Omit<InstanceIndexOptions, "beats"> & { beats?: Observable<unknown> },
): InstanceIndex {
  return new InstanceIndex({ ...options, beats: options.beats ?? NEVER });
}

/** A hub feed on its own hub bus: the list of the hub's own instances comes back to its store as on a real hub. */
export function testHubFeed(deps: Omit<HubFeedDeps, "sink" | "bus">): HubInstanceFeed {
  const bus = new MessageBus<HubTopics>();
  const feed = hubInstanceFeed({ ...deps, bus, sink: hostScoped(bus, "local") });
  feed.listen(bus);

  return feed;
}

export function testNodeFeed(deps: NodeFeedDeps): NodeInstanceFeed {
  return nodeInstanceFeed(deps);
}
