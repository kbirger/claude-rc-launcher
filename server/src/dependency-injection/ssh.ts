import type { Context } from "hono";
import { rename } from "node:fs/promises";
import path from "node:path";
import { isHubOnly } from "../config/parse";
import type { Config } from "../config/parse";
import { onError } from "../fallbacks";
import { hostAddressOf } from "../hosts/address";
import type { HostClient } from "../hosts/client";
import type { HostRegistry } from "../hosts/HostRegistry";
import { hostScoped } from "../hosts/hubTopics";
import type { HubBus } from "../hosts/hubTopics";
import type { NodeInstanceLister } from "../hosts/NodeInstanceLister";
import type { Instances } from "../instances";
import type { PushService } from "../push/PushService";
import { logToken } from "../roles";
import { LOCAL_HOST } from "../shared/hostid";
import { sshApi } from "../ssh/api/hub";
import type { LocalSsh } from "../ssh/api/local";
import { UnlockParser } from "../ssh/api/UnlockParser";
import { GrantStore } from "../ssh/hub/GrantStore";
import type { Grant } from "../ssh/hub/GrantStore";
import { MaintenancePlanner } from "../ssh/hub/MaintenancePlanner";
import { closeMessage, createMaintenanceNotifier, createRequestNotifier } from "../ssh/hub/notify";
import { PendingPhones } from "../ssh/hub/PendingPhones";
import { SshKeys } from "../ssh/hub/SshKeys";
import { SshKeyStore } from "../ssh/hub/SshKeyStore";
import { SshService } from "../ssh/hub/SshService";
import type { SshServiceDeps } from "../ssh/hub/SshService";
import { SshTargetService } from "../ssh/hub/SshTargetService";
import { SshUnlockService } from "../ssh/hub/SshUnlockService";
import { SshVaultStore } from "../ssh/hub/SshVaultStore";
import { TargetLocks } from "../ssh/hub/TargetLocks";
import type { SshRunner } from "../ssh/sshrunner";
import { TargetStore } from "../ssh/TargetStore";
import { audit } from "./audit";
import type { HubDeps } from "./hub";
import { pushToAdmins } from "./push";
import { replaced } from "./replace";
import { localSsh, withSigners } from "./sshnode";

/** The client that the SSH service uses for a host: the in-process one for `local`, the client of the registry for any other id. */
export function sshHostClient(
  hostId: string,
  local: HostClient | undefined,
  remote: (hostId: string) => HostClient | undefined,
): HostClient | undefined {
  return hostId === LOCAL_HOST ? local : remote(hostId);
}

/** The host `local` has the SSH wiring of a node, in this process: no network and no node authentication in between. */
export interface LocalSshParts {
  localSsh: Pick<LocalSsh, "instances" | "sshUsable" | "client" | "sudo" | "start" | "stop">;
}

/** The SSH part of a hub that runs no sessions: no control socket, no grant route and no client for `local`. */
const noLocalSsh = (instances: Instances): LocalSshParts["localSsh"] => ({
  instances,
  sshUsable: () => Promise.resolve(false),
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
});

export function localSshParts(
  { cfg, deps, instances, bus }: { cfg: Config; deps: HubDeps; instances: Instances; bus: HubBus },
  replace: Partial<LocalSshParts> = {},
): LocalSshParts {
  const ssh = replaced(replace, "localSsh", () => {
    if (isHubOnly(cfg)) return noLocalSsh(instances);
    return localSsh({
      nodeSsh: withSigners(deps.driver),
      runSsh: deps.driver.maintenanceSsh,
      cfg,
      instances,
      // The brokers of `local` publish on the hub bus as a node stream does, with the host `local`.
      events: hostScoped(bus, LOCAL_HOST),
      ...(deps.sshDir ? { dir: deps.sshDir } : {}),
      ...(deps.deploySkill ? { deploySkill: deps.deploySkill } : {}),
      onError,
    });
  });

  return { localSsh: ssh };
}

/** What the SSH and sudo services need to find an instance by id, and to reach the host `local`. */
export interface ServiceWiring extends LocalSshParts {
  cfg: Config;
  hosts: HostRegistry;
  push: PushService;
  lister: NodeInstanceLister;
  /** Runs `ssh` on the hub machine for a maintenance grant. It comes from the driver. */
  runSsh: SshRunner;
}

/** SSH delegation. `stop` ends every grant, because the grant store holds unlocked keys. */
export interface HubSsh {
  service: SshService;
  keys: SshKeys;
  targets: TargetStore;
  grants: GrantStore;
  /** True when the hub host `local` has SSH wiring. Without it `local` is not a host of the SSH routes. */
  local?: boolean;
  stop: () => void;
}

/** The pushes of the SSH service: a maintenance grant, a request that waits for approval, and the end of the wait. */
function sshNotifiers(push: PushService, grants: GrantStore, lister: NodeInstanceLister) {
  const send = pushToAdmins(push);
  const isPending = (grantId: string) => grants.get(grantId)?.state === "pending";

  return {
    notifyClose: (grant: Grant) => void send(closeMessage(grant)),
    notifyMaintenance: createMaintenanceNotifier({
      send,
      isPending,
      onError: (text) => {
        audit(`push notify: maintenance send failed: ${logToken(text)}`);
      },
    }),
    notify: createRequestNotifier({
      send,
      isPending,
      listInstances: (nodeId) => lister.list(nodeId),
      onError: (text) => {
        audit(`push notify: name lookup failed: ${logToken(text)}`);
      },
    }),
  };
}

/** What the SSH service is made from. `localReady` and `hasSsh` are the checks of the maintenance planner. */
export type SshServiceWiring = Omit<SshServiceDeps, "planner"> & {
  /** Whether the host `local` has the grant routes (not on Windows). */
  localReady?: () => boolean;
  /** Whether the hub machine has an `ssh` program. */
  hasSsh?: () => boolean;
};

export function sshService(deps: SshServiceWiring, replace: Partial<Pick<SshServiceDeps, "planner">> = {}): SshService {
  const { localReady, hasSsh, ...rest } = deps;
  const planner = replaced(
    replace,
    "planner",
    () =>
      new MaintenancePlanner({
        keys: deps.keys,
        targets: deps.targets,
        maintenanceNode: deps.maintenanceNode,
        isNode: (hostId) => deps.client(hostId) !== undefined,
        localReady: localReady ?? (() => deps.client(LOCAL_HOST) !== undefined),
        hasSsh: hasSsh ?? (() => Bun.which("ssh") !== null),
      }),
  );

  return new SshService({ ...rest, planner });
}

/**
 * The keys over `keys.json` (version 1) and `vault.json` (version 2). A hub that stopped between the write of the vault
 * and the rename of `keys.json` has both: the vault wins, and the rename runs now.
 */
function sshKeys(sshDir: string): SshKeys {
  const legacyFile = path.join(sshDir, "keys.json");
  const legacy = new SshKeyStore(legacyFile);
  const vault = new SshVaultStore(path.join(sshDir, "vault.json"));
  const retire = () => rename(legacyFile, path.join(sshDir, "keys.v1.json"));
  if (legacy.isSetUp() && vault.isSetUp())
    retire().catch((error: unknown) => {
      audit(`audit ssh keys.json rename failed=${logToken(String(error))}`);
    });
  return new SshKeys(legacy, vault, retire);
}

/** The host that runs SSH maintenance. A hub that runs no sessions has none until its configuration names a node. */
const maintenanceNodeOf = (cfg: Config): string | undefined =>
  cfg.sshMaintenanceNode ?? (isHubOnly(cfg) ? undefined : LOCAL_HOST);

export function createHubSsh(wiring: ServiceWiring): HubSsh {
  const { cfg, hosts, push, localSsh, lister } = wiring;
  const sshDir = path.join(cfg.stateDir, "ssh");
  const keys = sshKeys(sshDir);
  const targets = new TargetStore(path.join(sshDir, "targets.json"));
  // The grant store ends grants through the service, and the service needs the store: the hook is set right after both
  // exist. No grant can end before that, because a grant starts only from a request of a node.
  const hook: { service?: SshService } = {};

  const grants = new GrantStore({
    audit,
    onEnd: (grant) => hook.service?.onGrantEnd(grant),
    onLeavePending: (grant) => hook.service?.onGrantLeavePending(grant),
  });

  const service = sshService({
    keys,
    targets,
    grants,
    client: (hostId) => sshHostClient(hostId, localSsh.client, (id) => hosts.get(id)?.client),
    audit,
    // A maintenance grant of the host `local` runs `ssh` on the hub machine, through the grant files of `local`.
    runSsh: wiring.runSsh,
    maintenanceNode: maintenanceNodeOf(cfg),
    hasSsh: () => Bun.which("ssh") !== null,
    localReady: () => localSsh.client !== undefined,
    ...sshNotifiers(push, grants, lister),
  });
  hook.service = service;

  return {
    service,
    keys,
    targets,
    grants,
    ...(localSsh.client ? { local: true } : {}),
    stop: () => {
      // The grant store holds unlocked keys: end every grant, so that the keys are destroyed.
      grants.endWhere(() => true, "hub-restart");
    },
  };
}

/** Tells the SSH service that a node is online. A failure is audited, never thrown. */
export function announceOnline(ssh: SshService, host: string): void {
  ssh.onNodeOnline(host).catch((error: unknown) => {
    audit(`audit ssh event=online node=${logToken(host)} failed=${logToken(String(error))}`);
  });
}

export interface SshRouterDeps {
  ssh: Pick<HubSsh, "service" | "keys" | "targets" | "grants" | "local">;
  registry: HostRegistry;
  /** The name of the user of the request. */
  user: (context: Context) => string;
}

/** The routes of SSH delegation. The browser API and the CLI API mount the same router, so both share one setup guard. */
export function sshHubRouter({ ssh, registry, user }: SshRouterDeps) {
  const { service, keys, targets, grants, local } = ssh;
  // The host `local` is a host of SSH only when it has the SSH wiring of a node.
  const hostIds = () => [...(local ? [LOCAL_HOST] : []), ...registry.list().map((entry) => entry.host.id)];
  const domain = new SshTargetService({
    service,
    keys,
    targets,
    grants,
    locks: new TargetLocks(service),
    hostAddress: (hostId) => hostAddressOf(registry, hostId),
    hostIds,
    audit,
  });

  const unlockSlots = new SshUnlockService({ keys, grants, phones: new PendingPhones(), audit });
  const unlock = new UnlockParser(keys);
  return sshApi({ service, keys, unlockSlots, targets, grants, domain, unlock, hostIds, user, audit });
}
