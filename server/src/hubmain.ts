import { InstanceIndex, InstancesStore } from "./instances";
import path from "node:path";
import { backgroundLookupFor, createApp, onError, sessionCatalogFor } from "./app";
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
import { createNodeWatchers } from "./hosts/nodewatcher";
import { instanceCloner } from "./instances/cloner";
import { refreshDaemonUnits } from "./instances/daemonrefresh";
import type { PlatformDriver } from "./platform/driver";
import { PushService } from "./push/PushService";
import { logToken, rolesFrom } from "./roles";
import { withLongUpdates } from "./serve";
import type { ServeLimits } from "./serve";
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
import type { UpdateHooks } from "./updates";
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

export async function startHub(cfg: Config, deps: HubDeps): Promise<{ port: number; stop(): void }> {
  if (cfg.mode !== "hub") throw new Error("startHub needs mode = hub");
  const hubKey = await loadOrCreateHubKey(cfg.stateDir);
  console.log(`hub key ${hubKey.kid} public_key=${hubKey.publicKey}`);
  const files = await loadWebFiles();
  if (!files.has("/index.html"))
    console.warn("warning: web UI not built (no embedded files and no web/dist); API only");

  if (cfg.userAuth?.mode === "oidc" && cfg.userAuth.oidc.issuer.startsWith("http:")) {
    console.warn(
      "warning: user_auth.oidc.issuer uses plain http; ID tokens are not signature-verified, so a network attacker could forge logins. Use https in production.",
    );
  }

  const { driver } = deps;
  const dirOwner = await driver.dirOwner();
  const instances = driver.instances;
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
  const updateLog = new UpdateLog();

  // Written once the record is loaded; the hooks of the hub's own updater only run after the server starts.
  let writeStep: (host: string, value: StepEvent) => void = () => {};

  const localHooks: UpdateHooks = {
    onStep: (event) => {
      if (event.step === "downloading") updateLog.clear("local");
      writeStep("local", event);
    },
    onLog: (line) => {
      updateLog.add("local", line);
    },
  };
  // One updater for the process: it holds the lock that refuses a second update while one runs.
  const update = driver.updater(localHooks);
  const cloner = instanceCloner(cfg, instances, driver.identityFor);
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
  // Both listeners come before `reconcileHub`, so that the settle of a hub update after its restart is also journaled and kept.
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
  // A hub update that restarted this process is settled before the first request.
  await record.reconcileHub(VERSION);
  await record.markStaleRunning();
  writeStep = stepWriter(record);
  const presenceSubs = new Set<(presence: Presence) => void>();
  const logPresence = presenceLogger((line, level) => {
    console[level](line);
  });
  // `list` reads `watchers` only when it is called, after the watchers exist.
  const presence = {
    list: () => watchers.presence(),
    onChange: (fn: (presence: Presence) => void) => (presenceSubs.add(fn), () => void presenceSubs.delete(fn)),
  };
  // One catalog, one started index and one store for the whole hub. The index feeds the store before it starts.
  const sessionCatalog = sessionCatalogFor(cfg);
  const store = new SessionsStore({ localName: cfg.name, registry: hosts, presence });
  const sessionIndex = new SessionIndex({ instances, catalog: sessionCatalog });
  sessionIndex.subscribe((event) => {
    store.set("local", event);
  });
  sessionIndex.start();
  const instancesStore = new InstancesStore({ localName: cfg.name, registry: hosts, presence });
  const instanceIndex = new InstanceIndex({ instances, background: backgroundLookupFor(instances) });
  instanceIndex.subscribe((event) => {
    instancesStore.set("local", event);
  });
  instanceIndex.start();
  // SSH delegation. The grant store ends grants through the service, and the service needs the store: the hook is set
  // right after both exist. No grant can end before that, because a grant starts only from a request of a node.
  const sshDir = path.join(cfg.stateDir, "ssh");
  const sshKeys = new SshKeyStore(path.join(sshDir, "keys.json"));
  const sshTargets = new TargetStore(path.join(sshDir, "targets.json"));

  const push = new PushService({
    dir: path.join(cfg.stateDir, "push"),
    subject: cfg.publicUrl,
    audit: (line) => {
      console.log(line);
    },
  });

  const sshAudit = (line: string) => {
    console.log(line);
  };

  // The host `local` has the SSH wiring of a node, in this process: no network and no node authentication in between.
  const localEvents = new NodeEvents();
  const localSsh = createLocalSsh({
    nodeSsh: driver.ssh,
    cfg,
    instances,
    events: localEvents,
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
    onError,
  });

  const sshHook: { service?: SshService } = {};
  const sshGrants = new GrantStore({
    audit: sshAudit,
    onEnd: (grant) => sshHook.service?.onGrantEnd(grant),
    onLeavePending: (grant) => sshHook.service?.onGrantLeavePending(grant),
  });
  const ssh = new SshService({
    keys: sshKeys,
    targets: sshTargets,
    grants: sshGrants,
    client: (hostId) => sshHostClient(hostId, localSsh.client, (id) => hosts.get(id)?.client),
    audit: sshAudit,
    // A maintenance grant runs `ssh` on the hub machine through the grant files of the host `local`.
    runSsh: defaultRunner,
    hasSsh: () => Bun.which("ssh") !== null,
    localReady: () => localSsh.client !== undefined,
    notifyClose: (grant) => void push.send(closeMessage(grant)),
    notifyMaintenance: createMaintenanceNotifier({
      send: (message) => push.send(message),
      isPending: (grantId) => sshGrants.get(grantId)?.state === "pending",
      onError: (text) => {
        sshAudit(`push notify: maintenance send failed: ${logToken(text)}`);
      },
    }),
    notify: createRequestNotifier({
      send: (message) => push.send(message),
      isPending: (grantId) => sshGrants.get(grantId)?.state === "pending",
      listInstances: (nodeId) => {
        if (nodeId === LOCAL_HOST) return localSsh.instances.list();
        const client = hosts.get(nodeId)?.client;
        if (!client) return undefined;
        return client.call("GET", "/api/instances", { timeoutMs: 3000 }).then((reply) => {
          if (reply.status < 200 || reply.status >= 300 || !Array.isArray(reply.body)) return [];
          return reply.body as { id: string; name: string }[];
        });
      },
      onError: (text) => {
        sshAudit(`push notify: name lookup failed: ${logToken(text)}`);
      },
    }),
  });
  sshHook.service = ssh;

  // The events of the local broker go straight to the service, as the events of a node stream do (`type` is the name).
  const offLocalSsh = localSsh.client
    ? localEvents.subscribe((event) => {
        const { type, ...data } = event;
        if (type === "ssh.request" || type === "ssh.sign" || type === "ssh.instance-off")
          ssh.onNodeEvent(LOCAL_HOST, type, data);
      })
    : () => {};

  // Sudo approval. It needs the `[sudo]` table and `public_url` for the redirect. Without them every request is refused.
  const sudoLocal = localSsh.sudo ? localHostClient(sudoLocalRouter(localSsh.sudo, onError)) : undefined;
  const sudoOn = cfg.sudo !== undefined && cfg.publicUrl !== "";
  const sudo = new SudoService({
    ...(cfg.sudo && sudoOn
      ? {
          oidc: {
            redirectUri: `${cfg.publicUrl.replace(/\/+$/, "")}/sudo/callback`,
            discover: sudoDiscover(cfg.sudo),
            exchange: sudoExchange,
          },
        }
      : {}),
    client: (hostId) => sshHostClient(hostId, sudoLocal, (id) => hosts.get(id)?.client),
    names: async (nodeId, instanceId) => {
      const node = nodeId === LOCAL_HOST ? cfg.name : (hosts.get(nodeId)?.host.name ?? nodeId);
      let list: { id: string; name: string }[] = [];

      if (nodeId === LOCAL_HOST) {
        list = await localSsh.instances.list();
      } else {
        const reply = await hosts.get(nodeId)?.client.call("GET", "/api/instances", { timeoutMs: 3000 });
        if (reply && reply.status >= 200 && reply.status < 300 && Array.isArray(reply.body))
          list = reply.body as { id: string; name: string }[];
      }

      return { node, instance: list.find((item) => item.id === instanceId)?.name ?? instanceId };
    },
    push: (message) => push.send(message),
    audit: sshAudit,
  });

  // The events of the local broker go straight to the service, as the events of a node stream do.
  const offLocalSudo = localSsh.sudo
    ? localEvents.subscribe((event) => {
        const { type, ...data } = event;
        // Every `sudo.` event, as the node watcher forwards them. The service ignores a name that it does not know.
        if (type.startsWith("sudo.")) sudo.onNodeEvent(LOCAL_HOST, type, data);
      })
    : () => {};

  const watchers = createNodeWatchers({
    registry: hosts,
    log: updateLog,
    onPresence: (item) => {
      logPresence(item);

      for (const fn of [...presenceSubs]) {
        try {
          fn(item);
        } catch {
          // a broken subscriber must not stop the others
        }
      }
    },
    onStep: writeStep,
    onSessions: (host, payload) => {
      store.set(host, payload);
    },
    onInstances: (host, payload) => {
      instancesStore.set(host, payload);
    },
    onSsh: (host, event, data) => {
      ssh.onNodeEvent(host, event, data);
    },
    onSudo: (host, event, data) => {
      sudo.onNodeEvent(host, event, data);
    },
    onOnline: (host) => {
      ssh.onNodeOnline(host).catch((error: unknown) => {
        sshAudit(`audit ssh event=online node=${logToken(host)} failed=${logToken(String(error))}`);
      });
    },
    onOffline: (host) => {
      ssh.onNodeOffline(host);
      sudo.onNodeOffline(host);
    },
    onRemoved: (host) => {
      ssh.onNodeRemoved(host);
      sudo.onNodeOffline(host);
    },
    ...(deps.watcher?.sleep ? { sleep: deps.watcher.sleep } : {}),
    ...(deps.watcher?.random ? { random: deps.watcher.random } : {}),
  });
  // One beat loop for the hub, built here so that stop() can end it: a stream still open at stop keeps it running.
  const timerOptions = deps.watchTimers ? { timers: deps.watchTimers } : {};
  const watch = new WatchFlag({ target: sessionIndex, ...timerOptions });
  const beatLoop = createBeatLoop({ registry: hosts, presence, local: watch, ...timerOptions });
  const instanceBeatLoop = createBeatLoop({
    registry: hosts,
    presence,
    local: new WatchFlag({ target: instanceIndex, ...timerOptions }),
    path: "/api/instance-watch",
    ...timerOptions,
  });
  // The restarting state of a node ends at once when its update entry settles without a new version.
  const offRecord = record.onChange((updateEntry) => {
    if (updateEntry.host !== "local" && (updateEntry.status === "unknown" || updateEntry.status === "rolled back"))
      watchers.endRestarting(updateEntry.host);
  });
  const { backgroundPlatform } = driver;
  // stop() aborts it, so that the update tracker ends its waits for nodes.
  const stopping = new AbortController();
  const app = createApp({
    cfg,
    instances: localSsh.instances,
    sshUsable: localSsh.sshUsable,
    userAuth,
    staticHandler: staticHandler(files),
    dirOwner,
    hosts,
    update,
    latest,
    releaseList,
    clientVersions: driver.clientVersions,
    updates: record,
    stopSignal: stopping.signal,
    history,
    updateLog,
    presence,
    sessions: sessionCatalog,
    sessionIndex,
    sessionsStore: store,
    beatLoop,
    instanceIndex,
    instancesStore,
    instanceBeatLoop,
    push,
    sudo,
    ssh: {
      service: ssh,
      keys: sshKeys,
      targets: sshTargets,
      grants: sshGrants,
      ...(localSsh.client ? { local: true } : {}),
    },
    ...(cloner ? { cloner } : {}),
    ...(cli ? { cli } : {}),
    ...(backgroundPlatform ? { backgroundPlatform } : {}),
  });
  // The folders of the instances that opted in get their sockets now, and the broker gets the targets of `local`.
  await localSsh.start();
  // The hub is a host with instances too. A daemon unit with an older text gets the text of today, in the background.
  const daemonRefresh = refreshDaemonUnits(instances);

  if (localSsh.client) {
    ssh.onNodeOnline(LOCAL_HOST).catch((error: unknown) => {
      sshAudit(`audit ssh event=online node=${logToken(LOCAL_HOST)} failed=${logToken(String(error))}`);
    });
  }

  const server = Bun.serve({
    port: cfg.port,
    hostname: cfg.host,
    fetch: withLongUpdates(app, deps.limits?.updateIdleTimeout),
    ...(deps.limits?.idleTimeout ? { idleTimeout: deps.limits.idleTimeout } : {}),
  });
  console.log(`listening on ${cfg.host}:${server.port}`);
  console.log(`public URL: ${cfg.publicUrl}`);
  const listed = hosts.list();
  if (listed.length)
    console.log(`hosts: ${listed.map((hostEntry) => `${hostEntry.host.id} (${hostEntry.host.url})`).join(", ")}`);
  if (cli) console.log("cli login: enabled");
  if (sudoOn) console.log("sudo approval: enabled");
  else if (cfg.sudo) console.warn("sudo approval: off (public_url is empty, so there is no redirect address)");
  else console.log("sudo approval: off (no [sudo] table in the configuration)");
  const { port } = server;
  if (port === undefined) throw new Error("the hub server did not get a port");
  return {
    port,
    stop: () => {
      // The grant store holds unlocked keys: end every grant, so that the keys are destroyed.
      sshGrants.endWhere(() => true, "hub-restart");
      offLocalSsh();
      // Every waiting request is rejected, so that no session waits for a hub that is gone.
      sudo.stop();
      offLocalSudo();
      // It resets the grant routes of `local` (every agent socket closes), then closes the control sockets. It waits for
      // the refresh of the daemon units first, which never rejects.
      void daemonRefresh.then(() => localSsh.stop()).catch(() => {});
      offRecord();
      stopping.abort();
      watchers.stop();
      beatLoop.stop();
      instanceBeatLoop.stop();
      instanceIndex.stop();
      instancesStore.stop();
      watch.stop();
      sessionIndex.stop();
      store.stop();
      stopServer(server, app);
    },
  };
}
