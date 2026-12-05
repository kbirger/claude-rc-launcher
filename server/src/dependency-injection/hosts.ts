import type { HubKey } from "../auth/hubproof";
import type { Config, HostConfig } from "../config/parse";
import { createHostClient, hubAuthorizer, secretAuthorizer } from "../hosts/client";
import type { Authorizer, HostClient } from "../hosts/client";
import type { HostRegistry } from "../hosts/HostRegistry";
import { HostStreamWatcher } from "../hosts/HostStreamWatcher";
import { NodeCallbacks } from "../hosts/NodeCallbacks";
import type { NodeWatcherCallbacks } from "../hosts/NodeCallbacks";
import { NodeClock } from "../hosts/NodeClock";
import type { NodeClockOptions } from "../hosts/NodeClock";
import { NodeWatcherFleet } from "../hosts/NodeWatcherFleet";
import type { WatcherFactory } from "../hosts/NodeWatcherFleet";
import { PresenceBoard } from "../hosts/PresenceBoard";
import type { HubInstanceFeed } from "../instances";
import type { ProcessTreeHub } from "../sessions/ProcessTreeHub";
import type { SessionsStore } from "../sessions/SessionsStore";
import { LOCAL_HOST } from "../shared/hostid";
import type { Presence } from "../shared/presence";
import type { SshService } from "../ssh/hub/SshService";
import type { SudoService } from "../sudo/hub/SudoService";
import type { UpdateLog } from "../updates/UpdateLog";
import type { UpdateRecord } from "../updates/UpdateRecord";
import type { HubDeps } from "./hub";
import { replaced } from "./replace";
import { announceOnline } from "./ssh";
import type { UpdatesParts } from "./updates";

function authorizerFor(hostConfig: HostConfig, key: HubKey): Authorizer {
  return hostConfig.auth.type === "secret" ? secretAuthorizer(hostConfig.auth.secret) : hubAuthorizer(key, hostConfig);
}

export function hostClientFactory(key: HubKey): (hostConfig: HostConfig) => HostClient {
  return (hostConfig) => createHostClient(hostConfig, authorizerFor(hostConfig, key));
}

export function buildHostClients(cfg: Config, key: HubKey): Map<string, HostClient> {
  const makeClient = hostClientFactory(key);

  return new Map(cfg.hosts.map((hostConfig) => [hostConfig.id, makeClient(hostConfig)]));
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

/** Where the reports of the nodes go. */
export interface WatcherDeps {
  hosts: HostRegistry;
  updateLog: UpdateLog;
  writeStep: UpdatesParts["writeStep"];
  publish: (presence: Presence) => void;
  store: SessionsStore;
  feed: HubInstanceFeed;
  trees: ProcessTreeHub;
  ssh: SshService;
  sudo: SudoService;
  watcher: HubDeps["watcher"];
}

/** What a fleet is made from: where the reports go, the registry, and the time and chance of the watchers. */
export interface FleetDeps extends NodeWatcherCallbacks, NodeClockOptions {
  registry: Pick<HostRegistry, "list" | "get" | "onChange">;
  log: UpdateLog;
}

export interface FleetParts {
  clock: NodeClock;
  callbacks: NodeCallbacks;
  board: PresenceBoard;
  createWatcher: WatcherFactory;
}

/** A fleet with its clock, callbacks and board. It is not started. */
export function nodeWatcherFleet(deps: FleetDeps, replace: Partial<FleetParts> = {}): NodeWatcherFleet {
  const { registry, log } = deps;
  const clock = replaced(replace, "clock", () => new NodeClock(deps));
  const callbacks = replaced(replace, "callbacks", () => new NodeCallbacks(deps));
  const board = replaced(replace, "board", () => new PresenceBoard(callbacks, clock));
  const createWatcher = replaced(replace, "createWatcher", (): WatcherFactory => {
    const clientOf = (id: string) => registry.get(id)?.client;

    return (watch) => new HostStreamWatcher({ ...watch, board, callbacks, clock, log, clientOf });
  });

  return new NodeWatcherFleet({ registry, log, clock, callbacks, board, createWatcher });
}

/** Sends what each node reports on its event stream to the part of the hub that uses it. The fleet is not started. */
export function createWatchers(deps: WatcherDeps): NodeWatcherFleet {
  const { hosts, updateLog, writeStep, publish, store, feed, trees, ssh, sudo, watcher } = deps;

  return nodeWatcherFleet({
    registry: hosts,
    log: updateLog,
    onPresence: publish,
    onStep: writeStep,
    onSessions: (host, payload) => {
      store.set(host, payload);
    },
    onProcesses: (host, payload) => {
      trees.set(host, payload);
    },
    onInstances: (host, payload) => {
      feed.set(host, payload);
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
export function endRestartingOnSettle(record: UpdateRecord, watchers: NodeWatcherFleet): () => void {
  return record.onChange((updateEntry) => {
    if (updateEntry.host !== LOCAL_HOST && (updateEntry.status === "unknown" || updateEntry.status === "rolled back"))
      watchers.endRestarting(updateEntry.host);
  });
}
