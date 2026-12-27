import type { Hono, MiddlewareHandler } from "hono";
import type { SchedulerLike } from "rxjs";
import { createNodeApp } from "../app";
import { nodeAuth } from "../auth/node";
import type { Config, NodeConfig } from "../config/parse";
import { NodeStreamState } from "../hosts/NodeStreamState";
import type { NodeTopics } from "../hosts/nodeTopics";
import { ensureNodeCert } from "../hosts/tls";
import type { DirOwner, Instances } from "../instances";
import { refreshDaemonUnits } from "../instances/daemonrefresh";
import type { PlatformDriver } from "../platform/driver";
import type { ServeLimits } from "../serve";
import type { BackgroundPlatform, ProcessReader } from "../sessions";
import { Lifecycle } from "../shared/Lifecycle";
import { MessageBus } from "../shared/MessageBus";
import type { Timers } from "../shared/timers";
import type { NodeSsh, NodeSshOptions } from "../ssh/node/types";
import type { ClientVersionsLookup, DefinitionStatus, Updater } from "../updates";
import { NodeService } from "../updates/NodeService";
import { nodeInstancesParts } from "./instances";
import type { NodeInstancesParts } from "./instances";
import { replaced } from "./replace";
import { hostRouteObjects } from "./routes";
import { sessionsParts } from "./sessions";
import type { SessionsParts } from "./sessions";
import { mountSshRoutes, withSigners } from "./sshnode";

export interface NodeDeps<Backend extends Instances = Instances> {
  /** The parts that differ by operating system. The entry point of the platform builds it. */
  driver: PlatformDriver<Backend>;
  limits?: ServeLimits;
  events?: NodeStreamState;
  /**
   * The top folder for the SSH sockets and grant files. Default: `/run/claude-rc-ssh` on Linux (the account's runtime
   * folder in user scope), and the `ssh` folder in the data folder on Windows. Tests give a temporary folder.
   */
  sshDir?: string;
  /** Puts the `ssh-access` skill into a home. Tests give one, because the default writes into a real home. */
  deploySkill?: NodeSshOptions["deploySkill"];
  /**
   * For tests: the clock of the poll and of the watch window of the indexes, the timers of the process watches, and the
   * keepalive of the event stream and its timers.
   */
  pollScheduler?: SchedulerLike;
  watchTimers?: Timers;
  keepaliveMs?: number;
  streamTimers?: Timers;
}

/** What a node reads before its objects are made. */
export interface LoadedNode {
  cfg: Config;
  deps: NodeDeps;
  cert: { certPem: string; keyPem: string; fingerprintSha256: string };
  auth: MiddlewareHandler;
  dirOwner: DirOwner | undefined;
}

/** The SSH part of a node. A node without managed targets has no `sshManaged`. */
export type NodeSshPart = Pick<NodeSsh, "instances" | "sshUsable" | "ssh" | "sudo" | "start" | "stop"> & {
  sshManaged?: NodeSsh["sshManaged"];
};

type NodeLifecycle = Lifecycle<
  "sessionIndex" | "instanceFeed" | "processWatches" | "ssh" | "daemonRefresh" | "updateChecks" | "streamState" | "bus"
>;

export interface NodeParts extends SessionsParts, NodeInstancesParts {
  app: Hono;
  lifecycle: NodeLifecycle;
  /** The instance backend of the driver. */
  instances: Instances;
  events: NodeStreamState | undefined;
  sshNode: NodeSshPart;
  /** One updater for the process: it holds the lock that refuses a second update while one runs. */
  update: Updater | undefined;
  clientVersions: ClientVersionsLookup | undefined;
  definition: (() => DefinitionStatus | undefined) | undefined;
  backgroundPlatform: BackgroundPlatform | undefined;
  processReader: ProcessReader;
}

/** The `[tls]` and `[node_auth]` of the config. A node file without them, or without a name for the certificate, is refused. */
function requireNodeConfig(cfg: Config): NodeConfig {
  const node = cfg.node;
  if (cfg.mode !== "node" || !node) throw new Error("startNode needs mode = node with [tls] and [node_auth]");
  if (node.tls.names.length === 0) throw new Error("tls.names must list at least one DNS name or IP address");

  return node;
}

async function prepareCertificate(node: NodeConfig) {
  const cert = await ensureNodeCert({ dir: node.tls.stateDir, names: node.tls.names });
  console.log(`node certificate fingerprint sha256:${cert.fingerprintSha256}`);
  if (cert.created)
    console.log(`generated a new node certificate in ${node.tls.stateDir}; copy node-cert.pem to the hub's ca_file`);

  return cert;
}

export async function loadNode(cfg: Config, deps: NodeDeps): Promise<LoadedNode> {
  const node = requireNodeConfig(cfg);
  const cert = await prepareCertificate(node);
  const auth = nodeAuth({
    hubKeys: node.auth.hubKeys,
    selfFingerprint: "sha256:" + cert.fingerprintSha256,
    secretHashes: node.auth.secretHashes,
  });
  const dirOwner = await deps.driver.dirOwner();

  return { cfg, deps, cert, auth, dirOwner };
}

/** The SSH routes, the managed target routes and the SSH link of each instance that opted in. */
function createNodeSsh({ cfg, deps }: LoadedNode, instances: Instances, events: NodeStreamState | undefined): NodeSsh {
  return withSigners(deps.driver)({
    cfg,
    instances,
    // Without an event stream, the SSH wiring still needs somewhere to publish. Nobody reads that bus.
    events: events?.bus ?? new MessageBus<NodeTopics>(),
    ...(deps.sshDir ? { dir: deps.sshDir } : {}),
    ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
  });
}

/** The parts that come from the driver. */
type DriverParts = Pick<
  NodeParts,
  | "instances"
  | "events"
  | "sshNode"
  | "update"
  | "clientVersions"
  | "definition"
  | "backgroundPlatform"
  | "processReader"
>;

function driverParts(loaded: LoadedNode, replace: Partial<NodeParts>): DriverParts {
  const { driver } = loaded.deps;
  const instances = replaced(replace, "instances", () => driver.instances());
  const events = replaced(
    replace,
    "events",
    () => loaded.deps.events ?? new NodeStreamState(new MessageBus<NodeTopics>()),
  );

  return {
    instances,
    events,
    sshNode: replaced(replace, "sshNode", () => createNodeSsh(loaded, instances, events)),
    update: replaced(replace, "update", () => driver.updater(events?.hooks() ?? {})),
    clientVersions: replaced(replace, "clientVersions", () => driver.clientVersions()),
    definition: replaced(replace, "definition", () => driver.definition?.bind(driver)),
    backgroundPlatform: replaced(replace, "backgroundPlatform", () => driver.backgroundPlatform?.()),
    processReader: replaced(replace, "processReader", () => driver.processReader()),
  };
}

type Started = Pick<
  NodeParts,
  "instances" | "sessionIndex" | "instanceFeed" | "processWatches" | "sshNode" | "events" | "update"
> & {
  /** The node bus. Its end ends each open event stream. */
  bus: Pick<MessageBus<NodeTopics>, "close">;
};

/**
 * The process watches, the instance feed and the session index stop first, so that no poll or watch timer is left. The
 * SSH part stops after them. The state of the node stream stops following the bus. The bus closes last, after the
 * SSH stop, so that the last SSH messages still go out. Its end ends each open event stream.
 */
function nodeLifecycle(parts: Started): NodeLifecycle {
  const { instances, sessionIndex, instanceFeed, processWatches, sshNode, events, update, bus } = parts;
  let daemonRefresh: Promise<unknown> = Promise.resolve();
  let sshStopped: Promise<unknown> = Promise.resolve();

  const closeBus = () => {
    bus.close();
  };

  return new Lifecycle({
    parts: {
      sessionIndex: {
        start: () => {
          sessionIndex.start();
        },
        stop: () => {
          sessionIndex.stop();
        },
      },
      instanceFeed: { start: () => instanceFeed?.start(), stop: () => instanceFeed?.stop() },
      processWatches: {
        stop: () => {
          processWatches.stop();
        },
      },
      ssh: {
        start: () => sshNode.start(),
        // The SSH parts stop after the refresh of the daemon units, which never rejects.
        stop: () => {
          sshStopped = daemonRefresh.then(() => sshNode.stop());
        },
      },
      // A daemon unit with an older text gets the text of today, in the background, so that it never delays the listener.
      daemonRefresh: {
        start: () => {
          daemonRefresh = refreshDaemonUnits(instances);
        },
      },
      // After a restart, the checks that an update left behind go on.
      updateChecks: { start: () => update?.background?.start?.(), stop: () => update?.background?.stop?.() },
      streamState: {
        stop: () => {
          events?.stop();
        },
      },
      bus: {
        stop: () =>
          void sshStopped.then(closeBus, (error: unknown) => {
            console.error(`ssh stop failed: ${error instanceof Error ? error.message : String(error)}`);
            closeBus();
          }),
      },
    },
    startOrder: ["sessionIndex", "instanceFeed", "ssh", "daemonRefresh", "updateChecks"],
    stopOrder: ["updateChecks", "processWatches", "instanceFeed", "sessionIndex", "ssh", "streamState", "bus"],
  });
}

/** Mounts the routes of a node on the parts that were made for it. */
function nodeApp({ cfg, deps, auth, dirOwner }: LoadedNode, parts: Omit<NodeParts, "app" | "lifecycle">): Hono {
  const { sshNode, update, clientVersions, definition, cloner, instanceFeed, background } = parts;
  const routes = hostRouteObjects({
    cfg,
    instances: sshNode.instances,
    background,
    cloner,
    backgroundPlatform: parts.backgroundPlatform,
    run: deps.driver.run,
  });
  const node = new NodeService({ name: cfg.name, clone: cloner !== undefined, update, clientVersions, definition });

  return createNodeApp({
    auth,
    events: parts.events,
    keepaliveMs: deps.keepaliveMs,
    streamTimers: deps.streamTimers,
    sshNode,
    mountSsh: (api) => {
      mountSshRoutes(api, { ...sshNode, cfg, runSsh: deps.driver.maintenanceSsh });
    },
    sessionWatch: parts.sessionWatch,
    processWatches: parts.processWatches,
    instanceFeed,
    local: {
      cfg,
      instances: sshNode.instances,
      node,
      dirOwner,
      sessions: parts.catalog,
      sessionIndex: parts.sessionIndex,
      instanceFeed,
      cloner,
      sshUsable: sshNode.sshUsable,
      routes,
    },
  });
}

/** Creates the objects of a node and connects them. It starts nothing. */
export function assembleNode(loaded: LoadedNode, replace: Partial<NodeParts> = {}): NodeParts {
  const { cfg, deps } = loaded;
  const driven = driverParts(loaded, replace);
  const { events, sshNode } = driven;
  const { instances } = sshNode;
  // The index, the process watches and the instance feed publish on the bus of the event stream, when there is one.
  const sink = events ? { sink: events.bus } : {};
  // The heartbeat routes publish on the node bus, and the indexes read it there. A node without events still beats.
  const bus = events?.bus ?? new MessageBus<NodeTopics>();
  const pollScheduler = deps.pollScheduler ? { pollScheduler: deps.pollScheduler } : {};
  const sessions = sessionsParts(
    {
      cfg,
      instances,
      processReader: driven.processReader,
      ...sink,
      beats: bus.on("sessions.watch"),
      beat: () => {
        bus.publish("sessions.watch", {});
      },
      ...pollScheduler,
      ...(deps.watchTimers ? { watchTimers: deps.watchTimers } : {}),
    },
    replace,
  );
  const made = nodeInstancesParts(
    { cfg, base: driven.instances, instances, identityFor: deps.driver.identityFor, ...sink, ...pollScheduler },
    replace,
  );
  const app = nodeApp(loaded, { ...driven, ...sessions, ...made });
  const lifecycle = nodeLifecycle({ ...driven, ...sessions, ...made, bus });

  return { ...driven, ...sessions, ...made, app, lifecycle };
}
