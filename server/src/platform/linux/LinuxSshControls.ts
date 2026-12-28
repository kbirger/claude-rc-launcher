import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import type { Instance } from "../../instances";
import type { UserDirectory } from "../../shared/users";
import type { InstanceAgent, NodeSshOptions, SshBroker, UnixAgentTransportOptions } from "../../ssh";
import type { SudoBroker } from "../../sudo";
import type { SshControlFactory, SshControlLike } from "./LinuxSshControl";
import { AGENT_SOCKET, isNodeAccount } from "./unit";

/** The SSH agent of one instance, as its owner uses it. */
export type InstanceAgentLike = Pick<InstanceAgent, "start" | "stop">;

/** The sockets of one instance that are open, and what the control socket serves. */
interface OpenSockets {
  control: SshControlLike;
  allow: Allow;
  /** Missing without SSH requests, for another account than that of the node, and when it could not start. */
  agent?: InstanceAgentLike | undefined;
}

/** The kinds of request that an instance may send over its control socket. */
interface Allow {
  ssh: boolean;
  sudo: boolean;
}

interface Owner {
  uid: number;
  gid: number;
}

export interface LinuxSshControlsOptions {
  cfg: Config;
  users: UserDirectory;
  dir: string;
  events: NodeSshOptions["events"];
  broker: SshBroker;
  sudoBroker: SudoBroker;
  chown?: NodeSshOptions["chown"];
  log: (line: string) => void;
  createControl: SshControlFactory;
  /** Makes the SSH agent of an instance at an endpoint. */
  createInstanceAgent: (instanceId: string, endpoint: UnixAgentTransportOptions) => InstanceAgentLike;
  /** The uid of the node process. */
  ownUid: () => number | undefined;
}

/** The reason that a waiting sudo request gets when its instance turns sudo requests off or is deleted. */
const SUDO_INSTANCE_OFF = "the instance stopped sudo requests";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The uid and gid of this process. Undefined where the platform has none. */
function processOwner(): Owner | undefined {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || gid === undefined ? undefined : { uid, gid };
}

/**
 * The control sockets of a Linux node: one for each instance that opted in to SSH or sudo requests. `reconcile` brings
 * the sockets in line with the list of instances. The node does not remember sockets across a restart. With SSH requests
 * on, an instance that runs as the account of the node also has an SSH agent, as long as its control socket.
 */
export class LinuxSshControls {
  /** The uid and gid of the user of each instance, as of the last reconcile. */
  readonly owners = new Map<string, Owner>();
  private readonly controls = new Map<string, OpenSockets>();

  constructor(private readonly options: LinuxSshControlsOptions) {}

  /** Closes the sockets that the instances no longer ask for or ask for in another way, and opens the missing ones. */
  async reconcile(list: Instance[]): Promise<void> {
    const wanted = await this.wantedControls(list);
    await this.closeChanged(wanted);
    await this.openMissing(wanted);
  }

  /** Closes every socket, without an event: the node stops. */
  async stopAll(): Promise<void> {
    for (const [id, sockets] of this.controls) {
      this.controls.delete(id);
      await this.stopSockets(id, sockets);
    }
  }

  /** The instances that opted in, with the kinds. It also records the owner of each instance. */
  private async wantedControls(list: Instance[]): Promise<Map<string, Allow>> {
    this.owners.clear();
    const wanted = new Map<string, Allow>();

    for (const instance of list) {
      const owner = await this.ownerOf(instance);
      if (owner) this.owners.set(instance.id, owner);
      const allow = { ssh: instance.settings?.sshRequests === true, sudo: instance.settings?.sudoRequests === true };
      if (allow.ssh || allow.sudo) wanted.set(instance.id, allow);
    }

    return wanted;
  }

  /** The uid and gid of the user that an instance runs as. Undefined when the account is not in the passwd file. */
  private async ownerOf(instance: Instance): Promise<Owner | undefined> {
    const { cfg, users } = this.options;
    const account = instance.user ?? (cfg.scope === "user" ? undefined : cfg.serviceUser);

    if (account === undefined) return processOwner();
    const systemUser = await users.lookup(account);
    return systemUser ? { uid: systemUser.uid, gid: systemUser.gid } : undefined;
  }

  private async closeChanged(wanted: Map<string, Allow>): Promise<void> {
    for (const [id, current] of this.controls) {
      const next = wanted.get(id) ?? { ssh: false, sudo: false };
      if (next.ssh === current.allow.ssh && next.sudo === current.allow.sudo) continue;
      this.controls.delete(id);
      await this.close(id, current, next);
    }
  }

  private async close(id: string, current: OpenSockets, next: Allow): Promise<void> {
    const { events, sudoBroker } = this.options;
    const sudoOff = current.allow.sudo && !next.sudo;

    // The waiting sudo requests end first, so that their sessions read the reason before the socket closes. The stop
    // lets those answers go out.
    if (sudoOff) sudoBroker.endInstance(id, SUDO_INSTANCE_OFF);

    // The agent goes before the event below: the hub then ends the grants, and a login that lost its grant would ask for
    // a new one.
    await this.stopSockets(id, current);

    // The instance opted out of a kind or was deleted: the hub ends what it holds for that kind. A kind that stays on
    // gets a new socket below.
    if (current.allow.ssh && !next.ssh) events.publish("ssh.instance-off", { instanceId: id });
    if (sudoOff) events.publish("sudo.instance-off", { instanceId: id });
  }

  /** Stops the agent and then the control socket. A failure is one line, and it does not keep the other one open. */
  private async stopSockets(id: string, { control, agent }: OpenSockets): Promise<void> {
    const { log } = this.options;
    await agent?.stop().catch((error: unknown) => {
      log(`ssh agent of ${id}: cannot stop: ${messageOf(error)}`);
    });
    await control.stop().catch((error: unknown) => {
      log(`ssh control of ${id}: cannot stop: ${messageOf(error)}`);
    });
  }

  private async openMissing(wanted: Map<string, Allow>): Promise<void> {
    for (const [id, allow] of wanted) {
      const current = this.controls.get(id);
      if (current) await this.ensureAgent(id, current);
      else await this.open(id, allow);
    }
  }

  private async open(id: string, allow: Allow): Promise<void> {
    const { dir, log } = this.options;
    let control: SshControlLike | undefined;

    try {
      // The top folder belongs to the node: an instance user can enter it but cannot list it.
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o711);
      control = this.newControl(id, allow);
      await control.start();
    } catch (error) {
      // A failed start cleans up after itself. The stop makes sure of it.
      await control?.stop().catch(() => {});
      log(`ssh control of ${id}: cannot start: ${messageOf(error)}`);
      return;
    }

    // The start of the control socket made the folder of the instance.
    const sockets: OpenSockets = { control, allow };
    this.controls.set(id, sockets);
    await this.ensureAgent(id, sockets);
  }

  /** Starts the agent of an instance with SSH requests when it has none, also after an earlier start that failed. */
  private async ensureAgent(id: string, sockets: OpenSockets): Promise<void> {
    if (sockets.allow.ssh && !sockets.agent) sockets.agent = await this.openAgent(id);
  }

  /** Starts the SSH agent of an instance of the account of the node. A failure is one line: the control socket stays. */
  private async openAgent(id: string): Promise<InstanceAgentLike | undefined> {
    const { cfg, dir, chown, log, ownUid, createInstanceAgent } = this.options;
    const owner = this.owners.get(id);
    if (!isNodeAccount(cfg, owner?.uid, ownUid())) return undefined;
    const agent = createInstanceAgent(id, {
      path: join(dir, id, AGENT_SOCKET),
      topDir: dir,
      ...(owner ? { owner } : {}),
      ...(chown ? { chown } : {}),
    });

    try {
      await agent.start();
      return agent;
    } catch (error) {
      log(`ssh agent of ${id}: cannot start: ${messageOf(error)}`);
      return undefined;
    }
  }

  private newControl(id: string, allow: Allow): SshControlLike {
    const { dir, chown, broker, sudoBroker, createControl } = this.options;

    return createControl({
      dir,
      instanceId: id,
      allow,
      ...(this.owners.get(id) ?? {}),
      ...(chown ? { chown } : {}),
      targets: () => broker.targets(),
      request: (input) => broker.request(input),
      sudo: (input, onLink, signal) => sudoBroker.request(input, onLink, signal),
    });
  }
}
