import path from "node:path";
import { createApp, onError, sessionCatalogFor } from "./app";
import type { CliDeps } from "./app";
import { oidcUserAuth } from "./auth/api/oidc";
import { cliBearerAuth } from "./auth/cli";
import { loadOrCreateHubKey } from "./auth/hubproof";
import type { HubKey } from "./auth/hubproof";
import { createJwtVerifier, remoteKeys } from "./auth/jwt";
import type { JwtVerifier } from "./auth/jwt";
import { createOidcClient } from "./auth/oidc";
import type { OidcClient } from "./auth/oidc";
import { proxyJwtUserAuth } from "./auth/proxy";
import type { PeerResolver } from "./auth/proxy";
import type { UserAuthStrategy } from "./auth/user";
import type { Config, HostConfig } from "./config/parse";
import { createHostClient, hubAuthorizer, secretAuthorizer } from "./hosts/client";
import type { Authorizer, HostClient } from "./hosts/client";
import { HostRegistry } from "./hosts/HostRegistry";
import { NodeEvents } from "./hosts/NodeEvents";
import { NodeInstanceLister } from "./hosts/NodeInstanceLister";
import { createNodeWatchers } from "./hosts/nodewatcher";
import { PresenceBroadcaster } from "./hosts/PresenceBroadcaster";
import { HubInstanceFeed } from "./instances";
import type { DirOwner, Instances } from "./instances";
import { instanceCloner } from "./instances/cloner";
import { refreshDaemonUnits } from "./instances/daemonrefresh";
import type { PlatformDriver } from "./platform/driver";
import { PushService } from "./push/PushService";
import { logToken, rolesFrom } from "./roles";
import { withLongUpdates } from "./serve";
import type { ServeLimits } from "./serve";
import { BackgroundSessions } from "./sessions";
import { createBeatLoop } from "./sessions/beat";
import { SessionIndex } from "./sessions/SessionIndex";
import { SessionsStore } from "./sessions/SessionsStore";
import { WatchFlag } from "./sessions/WatchFlag";
import { LOCAL_HOST } from "./shared/hostid";
import type { Timers } from "./shared/PollSource";
import type { Presence } from "./shared/presence";
import { stopServer } from "./shared/sse";
import { VERSION } from "./shared/version";
import { createLocalSsh, localHostClient } from "./ssh/api/local";
import type { LocalSsh } from "./ssh/api/local";
import { GrantStore } from "./ssh/hub/GrantStore";
import { defaultRunner } from "./ssh/hub/maintenance";
import { closeMessage, createMaintenanceNotifier, createRequestNotifier } from "./ssh/hub/notify";
import { SshKeyStore } from "./ssh/hub/SshKeyStore";
import { SshService } from "./ssh/hub/SshService";
import type { NodeSshOptions } from "./ssh/node/types";
import { TargetStore } from "./ssh/TargetStore";
import { sudoLocalRouter } from "./sudo/api/local";
import { sudoDiscover, sudoExchange } from "./sudo/hub/openid";
import { SudoService } from "./sudo/hub/SudoService";
import type { Updater, UpdateHooks } from "./updates";
import { updateJournal } from "./updates/journal";
import { createLatestRelease } from "./updates/latest";
import { createReleaseList } from "./updates/releaselist";
import { UpdateHistory } from "./updates/UpdateHistory";
import { UpdateLog } from "./updates/UpdateLog";
import { UpdateRecord } from "./updates/UpdateRecord";
import { loadWebFiles } from "./web/files";
import { staticHandler } from "./web/static";

export interface HubDeps {
  /** The parts that differ by operating system. The entry point of the platform builds it. */
  driver: PlatformDriver;
  oidc?: OidcClient;
  verify?: JwtVerifier;
  peer?: PeerResolver;
  cliVerify?: JwtVerifier;
  limits?: ServeLimits;
  watcher?: { sleep?: (ms: number) => Promise<void>; random?: () => number };
  /** The timers of the local watch flag and of the beat loop. Default: real timers. */
  watchTimers?: Timers;
  /** The top folder for the SSH sockets and grant files of the host `local`. Default: `/run/claude-rc-ssh`. Tests give a temporary folder. */
  sshDir?: string;
  /** Puts the `ssh-access` skill into a home. Tests give one, because the default writes into a real home. */
  deploySkill?: NodeSshOptions["deploySkill"];
}

/** The client that the SSH service uses for a host: the in-process one for `local`, the client of the registry for any other id. */
export function sshHostClient(
  hostId: string,
  local: HostClient | undefined,
  remote: (hostId: string) => HostClient | undefined,
): HostClient | undefined {
  return hostId === LOCAL_HOST ? local : remote(hostId);
}

function buildUserAuth(cfg: Config, deps: HubDeps): UserAuthStrategy {
  const ua = cfg.userAuth;
  if (!ua) throw new Error("hub configuration has no user_auth");
  if (ua.mode === "oidc") return oidcUserAuth(cfg, deps.oidc ?? createOidcClient(cfg));
  const verify =
    deps.verify ?? createJwtVerifier({ keys: remoteKeys(ua.jwksUrl), issuer: ua.issuer, audience: ua.audience });
  return proxyJwtUserAuth({ settings: ua, verify, ...(deps.peer ? { peer: deps.peer } : {}) });
}

function authorizerFor(hostConfig: HostConfig, key: HubKey): Authorizer {
  return hostConfig.auth.type === "secret" ? secretAuthorizer(hostConfig.auth.secret) : hubAuthorizer(key, hostConfig);
}

export function buildHostClients(cfg: Config, key: HubKey): Map<string, HostClient> {
  const clients = new Map<string, HostClient>();
  for (const hostConfig of cfg.hosts)
    clients.set(hostConfig.id, createHostClient(hostConfig, authorizerFor(hostConfig, key)));
  return clients;
}

function buildCliDeps(
  cfg: Config,
  deps: HubDeps,
  makeClient: (hostConfig: HostConfig) => HostClient,
  hubKeys: string[],
): CliDeps | undefined {
  const cliAuthSettings = cfg.cliAuth;
  if (!cliAuthSettings) return undefined;
  const verify =
    deps.cliVerify ??
    createJwtVerifier({
      keys: remoteKeys(cliAuthSettings.jwksUrl),
      issuer: cliAuthSettings.issuer,
      audience: cliAuthSettings.clientId,
    });
  return {
    issuer: cliAuthSettings.issuer,
    clientId: cliAuthSettings.clientId,
    ...(rolesFrom(cfg.userAuth).scope ? { roleScope: rolesFrom(cfg.userAuth).scope } : {}),
    auth: cliBearerAuth({
      verify,
      roles: rolesFrom(cfg.userAuth),
      ...(cfg.userAuth?.allowedUsers ? { allowedUsers: cfg.userAuth.allowedUsers } : {}),
    }),
    makeClient,
    enrollment: { hubKeys },
  };
}

const PRESENCE_LEVEL: Record<Presence["status"], "log" | "warn" | "error"> = {
  online: "log",
  restarting: "log",
  offline: "warn",
  error: "error",
};

/** Returns a function that logs one line when the status or the reason of a host changes (never on a repeat or a version change). The level follows the status: online and restarting log, offline warns, error errors. */
export function presenceLogger(
  log: (line: string, level: "log" | "warn" | "error") => void,
): (presence: Presence) => void {
  const last = new Map<string, string>();

  return (presence) => {
    const key = `${presence.status}\u0000${presence.reason ?? ""}`;
    if (last.get(presence.host) === key) return;
    last.set(presence.host, key);
    log(
      `host ${presence.host}: ${presence.status}${presence.reason ? ` (${presence.reason})` : ""}`,
      PRESENCE_LEVEL[presence.status],
    );
  };
}

type StepEvent = Parameters<NonNullable<UpdateHooks["onStep"]>>[0];

/** Writes a step into the entry of a host while that entry runs; a settled or missing entry is left alone. `stepDetail` is `client` or `detail`, cut to 200 characters. */
export function stepWriter(record: UpdateRecord): (host: string, value: StepEvent) => void {
  return (host, event) => {
    const detail = (event.client ?? event.detail)?.slice(0, 200);
    const base = record.list().find((updateEntry) => updateEntry.host === host);
    if (base?.status !== "running") return;
    if (base.step === event.step && base.stepDetail === detail) return; // nothing changed: no write, no broadcast
    const { stepDetail: _drop, ...rest } = base;
    void record
      .setIf(
        { ...rest, step: event.step, ...(detail !== undefined ? { stepDetail: detail } : {}) },
        (cur) => cur?.status === "running" && cur.startedAt === base.startedAt,
      )
      .catch((err: unknown) => {
        console.error(`cannot record the update step of ${host}: ${err instanceof Error ? err.message : String(err)}`);
      });
  };
}

const audit = (line: string): void => {
  console.log(line);
};

const consoleLine = (line: string, level: "log" | "warn" | "error"): void => {
  console[level](line);
};

/** The parts of the hub that keep, run and report updates. */
interface HubUpdates {
  updateLog: UpdateLog;
  update: Updater;
  latest: ReturnType<typeof createLatestRelease>;
  releaseList: ReturnType<typeof createReleaseList>;
  record: UpdateRecord;
  history: UpdateHistory;
  writeStep: (host: string, value: StepEvent) => void;
}

/** Both listeners come before `reconcileHub`, so that the settle of a hub update after its restart is also journaled and kept. */
function listenToUpdateOutcomes(record: UpdateRecord, history: UpdateHistory, updateLog: UpdateLog): void {
  record.onChange(
    updateJournal((line, level) => {
      console[level](line);
    }),
  );
  record.onChange((updateEntry) => {
    if (updateEntry.status === "running") return;
    history.add(updateEntry, updateLog.get(updateEntry.host)).catch((err: unknown) => {
      console.error(`cannot write the update history: ${err instanceof Error ? err.message : String(err)}`);
    });
  });
}

async function composeUpdates(cfg: Config, driver: PlatformDriver): Promise<HubUpdates> {
  const updateLog = new UpdateLog();

  // Written once the record is loaded; the hooks of the hub's own updater only run after the server starts.
  let writeStep: (host: string, value: StepEvent) => void = () => {};

  // One updater for the process: it holds the lock that refuses a second update while one runs.
  const update = driver.updater({
    onStep: (event) => {
      if (event.step === "downloading") updateLog.clear("local");
      writeStep("local", event);
    },
    onLog: (line) => {
      updateLog.add("local", line);
    },
  });
  const latest = createLatestRelease({
    fetch: globalThis.fetch,
    onError: (item) => {
      console.warn(`[latest] ${item}`);
    },
  });
  // Fill the cache now, so the first host list after a start already knows whether the hub is stale. Startup does not wait for it.
  void latest.get().catch(() => {});
  const releaseList = createReleaseList({
    fetch: globalThis.fetch,
    onError: (item) => {
      console.warn(`[releases] ${item}`);
    },
  });
  const record = await UpdateRecord.load({ stateDir: cfg.stateDir });
  const history = await UpdateHistory.load({ stateDir: cfg.stateDir });
  listenToUpdateOutcomes(record, history, updateLog);
  // A hub update that restarted this process is settled before the first request.
  await record.reconcileHub(VERSION);
  await record.markStaleRunning();
  writeStep = stepWriter(record);
  return { updateLog, update, latest, releaseList, record, history, writeStep };
}

/** The sessions of the hub: one catalog, one started index and one store, and the instance feed. */
interface HubSessions {
  catalog: ReturnType<typeof sessionCatalogFor>;
  store: SessionsStore;
  index: SessionIndex;
  feed: HubInstanceFeed;
}

function composeSessions(
  cfg: Config,
  instances: Instances,
  hosts: HostRegistry,
  presence: PresenceBroadcaster,
): HubSessions {
  // One catalog, one started index and one store for the whole hub. The index feeds the store before it starts.
  const catalog = sessionCatalogFor(cfg);
  const store = new SessionsStore({ localName: cfg.name, registry: hosts, presence });
  const index = new SessionIndex({ instances, catalog });
  index.subscribe((event) => {
    store.set("local", event);
  });
  index.start();
  const feed = new HubInstanceFeed({
    localName: cfg.name,
    registry: hosts,
    presence,
    instances,
    background: new BackgroundSessions(instances),
  });
  return { catalog, store, index, feed };
}

function createPush(cfg: Config): PushService {
  return new PushService({ dir: path.join(cfg.stateDir, "push"), subject: cfg.publicUrl, audit });
}

/** The host `local` has the SSH wiring of a node, in this process: no network and no node authentication in between. */
interface LocalBroker {
  events: NodeEvents;
  ssh: LocalSsh;
}

function createLocalBroker(cfg: Config, deps: HubDeps, instances: Instances): LocalBroker {
  const events = new NodeEvents();

  const ssh = createLocalSsh({
    nodeSsh: deps.driver.ssh,
    cfg,
    instances,
    events,
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
    onError,
  });
  return { events, ssh };
}

/** What the SSH and sudo services need to find an instance by id, and to reach the host `local`. */
interface ServiceWiring {
  cfg: Config;
  hosts: HostRegistry;
  push: PushService;
  broker: LocalBroker;
  lister: NodeInstanceLister;
}

/** SSH delegation. `stop` ends every grant, because the grant store holds unlocked keys. */
interface HubSsh {
  service: SshService;
  keys: SshKeyStore;
  targets: TargetStore;
  grants: GrantStore;
  stop(): void;
}

/** The events of the local broker go straight to the service, as the events of a node stream do (`type` is the name). */
function forwardLocalSshEvents(broker: LocalBroker, service: SshService): () => void {
  if (!broker.ssh.client) return () => {};

  return broker.events.subscribe((event) => {
    const { type, ...data } = event;
    if (type === "ssh.request" || type === "ssh.sign" || type === "ssh.instance-off")
      service.onNodeEvent(LOCAL_HOST, type, data);
  });
}

/** The pushes of the SSH service: a maintenance grant, and a request that waits for approval. */
function sshNotifiers(push: PushService, grants: GrantStore, lister: NodeInstanceLister) {
  const isPending = (grantId: string) => grants.get(grantId)?.state === "pending";

  return {
    notifyMaintenance: createMaintenanceNotifier({
      send: (message) => push.send(message),
      isPending,
      onError: (text) => {
        audit(`push notify: maintenance send failed: ${logToken(text)}`);
      },
    }),
    notify: createRequestNotifier({
      send: (message) => push.send(message),
      isPending,
      listInstances: (nodeId) => lister.list(nodeId),
      onError: (text) => {
        audit(`push notify: name lookup failed: ${logToken(text)}`);
      },
    }),
  };
}

function composeSsh(wiring: ServiceWiring): HubSsh {
  const { cfg, hosts, push, broker, lister } = wiring;
  const sshDir = path.join(cfg.stateDir, "ssh");
  const keys = new SshKeyStore(path.join(sshDir, "keys.json"));
  const targets = new TargetStore(path.join(sshDir, "targets.json"));
  // The grant store ends grants through the service, and the service needs the store: the hook is set right after both
  // exist. No grant can end before that, because a grant starts only from a request of a node.
  const hook: { service?: SshService } = {};

  const grants = new GrantStore({
    audit,
    onEnd: (grant) => hook.service?.onGrantEnd(grant),
    onLeavePending: (grant) => hook.service?.onGrantLeavePending(grant),
  });

  const service = new SshService({
    keys,
    targets,
    grants,
    client: (hostId) => sshHostClient(hostId, broker.ssh.client, (id) => hosts.get(id)?.client),
    audit,
    // A maintenance grant runs `ssh` on the hub machine through the grant files of the host `local`.
    runSsh: defaultRunner,
    hasSsh: () => Bun.which("ssh") !== null,
    localReady: () => broker.ssh.client !== undefined,
    notifyClose: (grant) => void push.send(closeMessage(grant)),
    ...sshNotifiers(push, grants, lister),
  });
  hook.service = service;
  const offLocalEvents = forwardLocalSshEvents(broker, service);

  return {
    service,
    keys,
    targets,
    grants,
    stop: () => {
      // The grant store holds unlocked keys: end every grant, so that the keys are destroyed.
      grants.endWhere(() => true, "hub-restart");
      offLocalEvents();
    },
  };
}

/** Sudo approval. It needs the `[sudo]` table and `public_url` for the redirect. Without them every request is refused. */
function sudoEnabled(cfg: Config): boolean {
  return cfg.sudo !== undefined && cfg.publicUrl !== "";
}

function sudoOidcOptions(cfg: Config): Pick<ConstructorParameters<typeof SudoService>[0], "oidc"> {
  if (!cfg.sudo || !sudoEnabled(cfg)) return {};

  return {
    oidc: {
      redirectUri: `${cfg.publicUrl.replace(/\/+$/, "")}/sudo/callback`,
      discover: sudoDiscover(cfg.sudo),
      exchange: sudoExchange,
    },
  };
}

/** The node and the instance name that a sudo page shows. An unknown node or instance shows its id. */
function sudoNames(cfg: Config, hosts: HostRegistry, lister: NodeInstanceLister) {
  return async (nodeId: string, instanceId: string) => {
    const node = nodeId === LOCAL_HOST ? cfg.name : (hosts.get(nodeId)?.host.name ?? nodeId);
    const list = (await lister.list(nodeId)) ?? [];
    return { node, instance: list.find((item) => item.id === instanceId)?.name ?? instanceId };
  };
}

interface HubSudo {
  service: SudoService;
  stop(): void;
}

function composeSudo(wiring: ServiceWiring): HubSudo {
  const { cfg, hosts, push, broker, lister } = wiring;
  const local = broker.ssh.sudo ? localHostClient(sudoLocalRouter(broker.ssh.sudo, onError)) : undefined;

  const service = new SudoService({
    ...sudoOidcOptions(cfg),
    client: (hostId) => sshHostClient(hostId, local, (id) => hosts.get(id)?.client),
    names: sudoNames(cfg, hosts, lister),
    push: (message) => push.send(message),
    audit,
  });

  // The events of the local broker go straight to the service, as the events of a node stream do.
  const offLocalEvents = broker.ssh.sudo
    ? broker.events.subscribe((event) => {
        const { type, ...data } = event;
        // Every `sudo.` event, as the node watcher forwards them. The service ignores a name that it does not know.
        if (type.startsWith("sudo.")) service.onNodeEvent(LOCAL_HOST, type, data);
      })
    : () => {};

  return {
    service,
    stop: () => {
      // Every waiting request is rejected, so that no session waits for a hub that is gone.
      service.stop();
      offLocalEvents();
    },
  };
}

/** Tells the SSH service that a node is online. A failure is audited, never thrown. */
function announceOnline(ssh: SshService, host: string): void {
  ssh.onNodeOnline(host).catch((error: unknown) => {
    audit(`audit ssh event=online node=${logToken(host)} failed=${logToken(String(error))}`);
  });
}

/** Sends what each node reports on its event stream to the part of the hub that uses it. */
function composeWatchers(options: {
  hosts: HostRegistry;
  updates: HubUpdates;
  presence: PresenceBroadcaster;
  sessions: HubSessions;
  ssh: SshService;
  sudo: SudoService;
  watcher: HubDeps["watcher"];
}) {
  const { hosts, updates, presence, sessions, ssh, sudo, watcher } = options;

  return createNodeWatchers({
    registry: hosts,
    log: updates.updateLog,
    onPresence: (item) => {
      presence.publish(item);
    },
    onStep: updates.writeStep,
    onSessions: (host, payload) => {
      sessions.store.set(host, payload);
    },
    onInstances: (host, payload) => {
      sessions.feed.set(host, payload);
    },
    onSsh: (host, event, data) => {
      ssh.onNodeEvent(host, event, data);
    },
    onSudo: (host, event, data) => {
      sudo.onNodeEvent(host, event, data);
    },
    onOnline: (host) => {
      announceOnline(ssh, host);
    },
    onOffline: (host) => {
      ssh.onNodeOffline(host);
      sudo.onNodeOffline(host);
    },
    onRemoved: (host) => {
      ssh.onNodeRemoved(host);
      sudo.onNodeOffline(host);
    },
    ...(watcher?.sleep ? { sleep: watcher.sleep } : {}),
    ...(watcher?.random ? { random: watcher.random } : {}),
  });
}

/** The restarting state of a node ends at once when its update entry settles without a new version. */
function endRestartingOnSettle(record: UpdateRecord, watchers: ReturnType<typeof composeWatchers>): () => void {
  return record.onChange((updateEntry) => {
    if (updateEntry.host !== "local" && (updateEntry.status === "unknown" || updateEntry.status === "rolled back"))
      watchers.endRestarting(updateEntry.host);
  });
}

/** One beat loop for the hub, built here so that stop() can end it: a stream still open at stop keeps it running. */
function composeBeat(
  hosts: HostRegistry,
  presence: PresenceBroadcaster,
  sessions: HubSessions,
  watchTimers: Timers | undefined,
) {
  const timerOptions = watchTimers ? { timers: watchTimers } : {};
  const watch = new WatchFlag({ target: sessions.index, ...timerOptions });
  const beatLoop = createBeatLoop({ registry: hosts, presence, local: watch, ...timerOptions });
  return { watch, beatLoop };
}

/** What the hub knows before the parts that run: its web files, its login, its clients of the nodes and its hosts. */
interface HubBase {
  files: Awaited<ReturnType<typeof loadWebFiles>>;
  dirOwner: DirOwner | undefined;
  userAuth: UserAuthStrategy;
  cli: CliDeps | undefined;
  hosts: HostRegistry;
  /** Built here, before anything runs, because it throws when the driver can run commands as a user but cannot trust a folder. */
  cloner: ReturnType<typeof instanceCloner>;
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

async function prepareHub(cfg: Config, deps: HubDeps): Promise<HubBase> {
  const hubKey = await loadOrCreateHubKey(cfg.stateDir);
  console.log(`hub key ${hubKey.kid} public_key=${hubKey.publicKey}`);
  const files = await loadHubWebFiles();
  warnOnPlainHttpIssuer(cfg);
  const dirOwner = await deps.driver.dirOwner();
  const userAuth = buildUserAuth(cfg, deps);
  // Forwarded headers are not consulted: the secure-cookie decision comes from public_url (https: => Secure).
  const makeClient = (hostConfig: HostConfig): HostClient =>
    createHostClient(hostConfig, authorizerFor(hostConfig, hubKey));
  const cli = buildCliDeps(cfg, deps, makeClient, [hubKey.publicKey]);

  const hosts = await HostRegistry.load({
    stateDir: cfg.stateDir,
    hosts: cfg.hosts,
    clients: buildHostClients(cfg, hubKey),
    makeClient,
  });
  const cloner = instanceCloner(cfg, deps.driver.instances, deps.driver.identityFor);
  return { files, dirOwner, userAuth, cli, hosts, cloner };
}

/** The parts of the hub that run: updates, sessions, push, SSH, sudo and the watchers of the nodes. */
interface HubRuntime {
  updates: HubUpdates;
  presence: PresenceBroadcaster;
  sessions: HubSessions;
  push: PushService;
  broker: LocalBroker;
  ssh: HubSsh;
  sudo: HubSudo;
  watchers: ReturnType<typeof composeWatchers>;
  watch: WatchFlag;
  beatLoop: ReturnType<typeof createBeatLoop>;
  offRecord: () => void;
  /** stop() aborts it, so that the update tracker ends its waits for nodes. */
  stopping: AbortController;
}

async function composeRuntime(cfg: Config, deps: HubDeps, hosts: HostRegistry): Promise<HubRuntime> {
  const { driver } = deps;
  const updates = await composeUpdates(cfg, driver);
  const presence = new PresenceBroadcaster(presenceLogger(consoleLine));
  const sessions = composeSessions(cfg, driver.instances, hosts, presence);
  const push = createPush(cfg);
  const broker = createLocalBroker(cfg, deps, driver.instances);
  const lister = new NodeInstanceLister(hosts, () => broker.ssh.instances.list());
  const ssh = composeSsh({ cfg, hosts, push, broker, lister });
  const sudo = composeSudo({ cfg, hosts, push, broker, lister });
  const watchers = composeWatchers({
    hosts,
    updates,
    presence,
    sessions,
    ssh: ssh.service,
    sudo: sudo.service,
    watcher: deps.watcher,
  });
  presence.attach(watchers);
  const { watch, beatLoop } = composeBeat(hosts, presence, sessions, deps.watchTimers);
  const offRecord = endRestartingOnSettle(updates.record, watchers);
  const stopping = new AbortController();
  return { updates, presence, sessions, push, broker, ssh, sudo, watchers, watch, beatLoop, offRecord, stopping };
}

function createHubApp(cfg: Config, driver: PlatformDriver, base: HubBase, runtime: HubRuntime) {
  const { updates, sessions, ssh, broker } = runtime;
  const { cloner } = base;
  const { backgroundPlatform } = driver;

  return createApp({
    cfg,
    instances: broker.ssh.instances,
    sshUsable: broker.ssh.sshUsable,
    userAuth: base.userAuth,
    staticHandler: staticHandler(base.files),
    dirOwner: base.dirOwner,
    hosts: base.hosts,
    update: updates.update,
    latest: updates.latest,
    releaseList: updates.releaseList,
    clientVersions: driver.clientVersions,
    updates: updates.record,
    stopSignal: runtime.stopping.signal,
    history: updates.history,
    updateLog: updates.updateLog,
    presence: runtime.presence,
    sessions: sessions.catalog,
    sessionIndex: sessions.index,
    sessionsStore: sessions.store,
    beatLoop: runtime.beatLoop,
    instanceFeed: sessions.feed,
    push: runtime.push,
    sudo: runtime.sudo.service,
    ssh: {
      service: ssh.service,
      keys: ssh.keys,
      targets: ssh.targets,
      grants: ssh.grants,
      ...(broker.ssh.client ? { local: true } : {}),
    },
    ...(cloner ? { cloner } : {}),
    ...(base.cli ? { cli: base.cli } : {}),
    ...(backgroundPlatform ? { backgroundPlatform } : {}),
  });
}

function announceSudo(cfg: Config): void {
  if (sudoEnabled(cfg)) console.log("sudo approval: enabled");
  else if (cfg.sudo) console.warn("sudo approval: off (public_url is empty, so there is no redirect address)");
  else console.log("sudo approval: off (no [sudo] table in the configuration)");
}

function announceListening(cfg: Config, port: number | undefined, base: HubBase): void {
  console.log(`listening on ${cfg.host}:${port}`);
  console.log(`public URL: ${cfg.publicUrl}`);
  const listed = base.hosts.list();
  if (listed.length)
    console.log(`hosts: ${listed.map((hostEntry) => `${hostEntry.host.id} (${hostEntry.host.url})`).join(", ")}`);
  if (base.cli) console.log("cli login: enabled");
  announceSudo(cfg);
}

/** The parts of a running hub that stop() ends, besides the runtime. */
interface RunningHub {
  daemonRefresh: Promise<unknown>;
  server: ReturnType<typeof Bun.serve>;
  app: ReturnType<typeof createApp>;
}

/** The steps of stop(), in the order that it runs them. */
function hubStopSteps(runtime: HubRuntime, running: RunningHub): (() => void)[] {
  const { ssh, sudo, broker, sessions } = runtime;

  return [
    () => {
      ssh.stop();
    },
    () => {
      sudo.stop();
    },
    // It resets the grant routes of `local` (every agent socket closes), then closes the control sockets. It waits for
    // the refresh of the daemon units first, which never rejects.
    () => void running.daemonRefresh.then(() => broker.ssh.stop()).catch(() => {}),
    runtime.offRecord,
    () => {
      runtime.stopping.abort();
    },
    () => {
      runtime.watchers.stop();
    },
    () => {
      runtime.beatLoop.stop();
    },
    () => {
      sessions.feed.stop();
    },
    () => {
      runtime.watch.stop();
    },
    () => {
      sessions.index.stop();
    },
    () => {
      sessions.store.stop();
    },
    () => {
      stopServer(running.server, running.app);
    },
  ];
}

export async function startHub(cfg: Config, deps: HubDeps): Promise<{ port: number; stop(): void }> {
  if (cfg.mode !== "hub") throw new Error("startHub needs mode = hub");
  const { driver } = deps;
  const base = await prepareHub(cfg, deps);
  const runtime = await composeRuntime(cfg, deps, base.hosts);
  const app = createHubApp(cfg, driver, base, runtime);
  const { broker, ssh } = runtime;
  // The folders of the instances that opted in get their sockets now, and the broker gets the targets of `local`.
  await broker.ssh.start();
  // The hub is a host with instances too. A daemon unit with an older text gets the text of today, in the background.
  const daemonRefresh = refreshDaemonUnits(driver.instances);
  if (broker.ssh.client) announceOnline(ssh.service, LOCAL_HOST);

  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.host,
    fetch: withLongUpdates(app, deps.limits?.updateIdleTimeout),
    ...(deps.limits?.idleTimeout ? { idleTimeout: deps.limits.idleTimeout } : {}),
  });
  announceListening(cfg, server.port, base);
  const { port } = server;
  if (port === undefined) throw new Error("the hub server did not get a port");
  const steps = hubStopSteps(runtime, { daemonRefresh, server, app });

  return {
    port,
    stop: () => {
      for (const step of steps) step();
    },
  };
}
