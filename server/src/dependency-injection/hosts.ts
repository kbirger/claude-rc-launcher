import type { HubKey } from "../auth/hubproof";
import type { Config, HostConfig } from "../config/parse";
import { createHostClient, hubAuthorizer, secretAuthorizer } from "../hosts/client";
import type { Authorizer, HostClient } from "../hosts/client";
import type { HostRegistry } from "../hosts/HostRegistry";
import { HostStreamWatcher } from "../hosts/HostStreamWatcher";
import type { HubBus } from "../hosts/hubTopics";
import { NodeClock } from "../hosts/NodeClock";
import type { NodeClockOptions } from "../hosts/NodeClock";
import { NodeWatcherFleet } from "../hosts/NodeWatcherFleet";
import type { WatcherFactory } from "../hosts/NodeWatcherFleet";
import { PresenceBoard } from "../hosts/PresenceBoard";
import type { PresenceLog } from "../hosts/PresenceLog";
import type { HubInstanceFeed } from "../instances";
import type { ProcessTreeHub } from "../sessions/ProcessTreeHub";
import type { SessionsStore } from "../sessions/SessionsStore";
import { LOCAL_HOST } from "../shared/hostid";
import type { Presence } from "../shared/presence";
import type { SshService } from "../ssh/hub/SshService";
import type { SudoChangeService } from "../sudo/hub/SudoChangeService";
import type { SudoService } from "../sudo/hub/SudoService";
import type { UpdateLog } from "../updates/UpdateLog";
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

/** What the node watchers need: the registry, the update log, the hub bus where they publish, and their time. */
export interface WatcherDeps {
  hosts: HostRegistry;
  updateLog: UpdateLog;
  bus: HubBus;
  watcher: HubDeps["watcher"];
}

/** The parts of the hub that take what the nodes report from the hub bus. */
export interface HubConsumers {
  writeStep: UpdatesParts["writeStep"];
  presenceLog: Pick<PresenceLog, "listen">;
  store: Pick<SessionsStore, "listen">;
  feed: Pick<HubInstanceFeed, "listen">;
  trees: Pick<ProcessTreeHub, "listen">;
  /** Missing when the hub has no SSH delegation or no sudo approval. */
  ssh: SshService | undefined;
  sudo: Pick<SudoService, "listen"> | undefined;
  /** The device changes of sudo: they refresh the signers of a host and deliver to it when it comes online. */
  sudoChanges?: Pick<SudoChangeService, "listen"> | undefined;
}

/** What a fleet is made from: the registry, the update log, the hub bus, and the time and chance of the watchers. */
export interface FleetDeps extends NodeClockOptions {
  registry: Pick<HostRegistry, "list" | "get">;
  log: UpdateLog;
  bus: HubBus;
}

export interface FleetParts {
  clock: NodeClock;
  board: PresenceBoard;
  createWatcher: WatcherFactory;
}

/** A fleet with its clock and board. It is not started. */
export function nodeWatcherFleet(deps: FleetDeps, replace: Partial<FleetParts> = {}): NodeWatcherFleet {
  const { registry, log, bus } = deps;
  const clock = replaced(replace, "clock", () => new NodeClock(deps));
  const board = replaced(replace, "board", () => new PresenceBoard(bus, clock));
  const createWatcher = replaced(replace, "createWatcher", (): WatcherFactory => {
    const clientOf = (id: string) => registry.get(id)?.client;

    return (watch) => new HostStreamWatcher({ ...watch, board, bus, clock, log, clientOf });
  });

  return new NodeWatcherFleet({ registry, log, clock, bus, board, createWatcher });
}

/** The node watchers. Each publishes what its node reports on the hub bus. The fleet is not started. */
export function createWatchers(deps: WatcherDeps): NodeWatcherFleet {
  const { hosts, updateLog, bus, watcher } = deps;

  return nodeWatcherFleet({
    registry: hosts,
    log: updateLog,
    bus,
    ...(watcher?.sleep ? { sleep: watcher.sleep } : {}),
    ...(watcher?.random ? { random: watcher.random } : {}),
  });
}

/** Connects the parts of the hub that use what the nodes report to the hub bus. The result ends every subscription. */
export function listenHubConsumers(bus: HubBus, consumers: HubConsumers): () => void {
  const { writeStep, presenceLog, ssh, sudo } = consumers;
  const offs = [
    consumers.store.listen(bus),
    consumers.feed.listen(bus),
    consumers.trees.listen(bus),
    presenceLog.listen(bus),
    bus.subscribe("node.step", ({ host, value }) => {
      writeStep(host, value);
    }),
    ...(ssh
      ? [
          ssh.listen(bus),
          bus.subscribe("host.online", ({ host }) => {
            announceOnline(ssh, host);
          }),
        ]
      : []),
    ...(sudo ? [sudo.listen(bus)] : []),
    ...(consumers.sudoChanges ? [consumers.sudoChanges.listen(bus)] : []),
  ];

  return () => {
    for (const off of offs) off();
  };
}

/** The restarting state of a node ends at once when its update entry settles without a new version. */
export function endRestartingOnSettle(bus: Pick<HubBus, "subscribe">, watchers: NodeWatcherFleet): () => void {
  return bus.subscribe("update.entry", (updateEntry) => {
    if (updateEntry.host !== LOCAL_HOST && (updateEntry.status === "unknown" || updateEntry.status === "rolled back"))
      watchers.endRestarting(updateEntry.host);
  });
}
