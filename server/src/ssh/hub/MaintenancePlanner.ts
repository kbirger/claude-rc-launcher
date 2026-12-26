import { HOST_ID_RE, LOCAL_HOST } from "../../shared/hostid";
import { HttpError } from "../../shared/HttpError";
import { validSources } from "../provisioner";
import { hasProvisioner, MAX_NODES, TargetError } from "../TargetStore";
import type { Target, TargetStore } from "../TargetStore";
import type { Maintenance, MaintenanceAction } from "./GrantStore";
import { KeyError } from "./KeyError";
import type { SshKeys } from "./SshKeys";
import type { KeySlot } from "./storekeys";

export const NO_SSH_PROGRAM = "the hub has no ssh program: install the OpenSSH client on the hub machine";

export const NO_MAINTENANCE_NODE =
  "no node runs SSH maintenance: set maintenance_node in the [ssh] section of the hub configuration";

export interface MaintenancePlannerDeps {
  keys: SshKeys;
  targets: TargetStore;
  /** The host that runs `ssh` for maintenance: `local`, a node, or undefined when the hub names none. */
  maintenanceNode: string | undefined;
  /** Whether a host id is a node of the hub. */
  isNode: (hostId: string) => boolean;
  /** Whether the host `local` has the grant routes (not on Windows). */
  localReady: () => boolean;
  /** Whether the hub machine has an `ssh` program. */
  hasSsh: () => boolean;
}

function needSources(list: string[], empty: string): void {
  if (list.length === 0) throw new TargetError(409, empty);
  // A ruling of the owner: the script takes exact addresses and host names only, no pattern.
  if (!validSources(list))
    throw new TargetError(409, "a source address of the list is not an exact address or host name");
}

function planOtherAction(
  action: MaintenanceAction,
  fromNodes: string[],
  fromSources: string[],
  toNodes: string[] | undefined,
): Maintenance {
  if (toNodes !== undefined) throw new TargetError(400, "only the action sources takes a new node list");
  // `install` sends the stored list first, so the list must be one that the script takes.
  if (action === "install") needSources(fromSources, "no node of this target has access enabled with a source address");
  return { action, fromNodes, fromSources };
}

/**
 * The preconditions of a maintenance grant, and its lists. Each check throws a refusal with a plain text, and the
 * checks run in a fixed order, so the first failing one is the one that the owner reads.
 */
export class MaintenancePlanner {
  constructor(private readonly deps: MaintenancePlannerDeps) {}

  plan(target: Target, action: MaintenanceAction, toNodes: string[] | undefined): Maintenance {
    this.requireProvisioner(target);
    this.requireSource(target, this.requireRunner());
    this.requireKeysAndHostKey(target);
    const fromNodes = [...target.nodes];
    const fromSources = this.deps.targets.sourcesOf(target);
    if (action === "sources") return this.planSources(fromNodes, fromSources, toNodes);
    return planOtherAction(action, fromNodes, fromSources, toNodes);
  }

  private requireProvisioner(target: Target): void {
    if (target.managedHost !== undefined) throw new TargetError(409, "the target is a managed target");
    if (!hasProvisioner(target) || !this.hasKey(target.id, "provisioner"))
      throw new TargetError(409, "this target has no provisioner");
  }

  /** The host that runs the maintenance. The `ssh` program of a node is checked by the run itself. */
  private requireRunner(): string {
    const node = this.deps.maintenanceNode;
    if (node === undefined) throw new TargetError(409, NO_MAINTENANCE_NODE);
    if (node === LOCAL_HOST) this.requireLocalRunner();
    else if (!this.deps.isNode(node))
      throw new TargetError(409, `the maintenance node ${node} is not a node of the hub`);
    return node;
  }

  private requireLocalRunner(): void {
    if (!this.deps.localReady()) throw new HttpError(501, "the hub cannot run maintenance on this system");
    if (!this.deps.hasSsh()) throw new TargetError(409, NO_SSH_PROGRAM);
  }

  /** The maintenance node runs the script over ssh, so it needs access with the source address that the script knows. */
  private requireSource(target: Target, node: string): void {
    const access = this.deps.targets.nodeAccess(node);
    if (access?.enabled !== true || !access.sourceAddress)
      throw new TargetError(409, `turn on SSH access for the node ${node} with a source address`);
    if (access.sourceAddress !== target.provisionerSource)
      throw new TargetError(
        409,
        `the source address of ${node} changed since the provisioner was installed: run claude-rc ssh target provisioner ${target.id} --identity <file>`,
      );
  }

  private requireKeysAndHostKey(target: Target): void {
    const { keys } = this.deps;
    if (keys.pendingRewraps("main").includes(target.id) || keys.pendingRewraps("provisioner").includes(target.id))
      throw new TargetError(409, "this target needs its key to be recovered");
    if (!target.hostKey) throw new TargetError(409, "the host key of the target is not pinned");
  }

  private planSources(fromNodes: string[], fromSources: string[], toNodes: string[] | undefined): Maintenance {
    if (!isDistinctHostIds(toNodes)) throw new TargetError(400, "the new node list must be distinct host ids");
    const toSources = this.deps.targets.sourcesOf({ nodes: toNodes });
    needSources(toSources, "no node of the new list has access enabled with a source address");
    return { action: "sources", fromNodes, toNodes: [...toNodes], fromSources, toSources };
  }

  private hasKey(targetId: string, slot: KeySlot): boolean {
    try {
      this.deps.keys.publicLine(targetId, slot);
      return true;
    } catch (error) {
      if (error instanceof KeyError && error.code === "no-key") return false;
      throw error;
    }
  }
}

function isDistinctHostIds(list: string[] | undefined): list is string[] {
  return (
    Array.isArray(list) &&
    list.length <= MAX_NODES &&
    list.every((id) => typeof id === "string" && HOST_ID_RE.test(id)) &&
    new Set(list).size === list.length
  );
}
