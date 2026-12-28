import { settledWithin } from "../../shared/settledwithin";
import { AGENT_VARIABLE, GrantTable, PendingSigns, SshBroker, serialSync, withSync } from "../../ssh";
import type { AgentTransport, InstanceAgentOptions, NodeSsh, SshManagedRoutes, SshNodeOptions } from "../../ssh";
import { SUDO_SKILL_DIR, SudoBroker } from "../../sudo";
import type { WindowsSshOptions, WinSshParts } from "./ssh";
import type { SshClientCheck } from "./sshclient";
import { ensurePrivateFolder, removeStaleGrantFiles } from "./sshfiles";
import { WindowsGrantPlatform } from "./WindowsGrantPlatform";
import { WinInstanceAgents } from "./WinInstanceAgents";
import type { InstanceAllow } from "./WinSshBridge";
import { WinSshControl } from "./WinSshControl";

/** How long the result of the client check stays valid for the settings help and for a change of the setting. */
export const CLIENT_CACHE_MS = 30_000;

/** How long a stop waits for a write of the ssh config. A check of many targets can take longer. */
const CONFIG_STOP_WAIT_MS = 1000;

/** What a waiting sudo request reads when its instance turns sudo requests off, as on Linux. */
const SUDO_INSTANCE_OFF = "the instance stopped sudo requests";

const NOTHING: InstanceAllow = { ssh: false, sudo: false };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ListedInstance = Awaited<ReturnType<WindowsSshOptions["instances"]["list"]>>[number];

/** What each instance allows now, by its id. */
function allowOfEach(list: ListedInstance[]): Map<string, InstanceAllow> {
  return new Map(
    list.map((item) => [
      item.id,
      { ssh: item.settings?.sshRequests === true, sudo: item.settings?.sudoRequests === true },
    ]),
  );
}

/**
 * The SSH wiring of a Windows node that offers SSH requests. The agent of a grant is a named pipe, the files have
 * access lists, and the control channel is one named pipe with a token for each instance (WinSshControl.ts). Every grant
 * checks the client again.
 */
export class WinSshNode {
  private readonly broker: SshBroker;
  private readonly grants = new GrantTable();
  private readonly signs: PendingSigns;
  private readonly sudoBroker: SudoBroker;
  private readonly transports: ReturnType<WinSshParts["transports"]>;
  private readonly agents: WinInstanceAgents;
  private readonly control: WinSshControl;
  /** The instances that have a token, with what it allows, so that one that turns a kind off can be reported. */
  private readonly withToken = new Map<string, InstanceAllow>();
  private sidText: string | undefined;
  private cached: { at: number; result: SshClientCheck } | undefined;
  /** Set only after the control pipe is open, so no instance gets an empty pipe name. */
  private pipe = "";
  /** True once the sudo skill is in the home of the service user. A failure leaves it false, so the next sync tries again. */
  private sudoSkillDeployed = false;
  /** The last change of the ssh config. Neither the start nor an answer to the hub waits for it. */
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: WindowsSshOptions,
    private readonly parts: WinSshParts,
    private readonly sshManaged: SshManagedRoutes,
  ) {
    this.broker = new SshBroker({
      events: options.events,
      onTargets: (targets) => {
        if (this.writesConfig()) this.writing = parts.clientConfig.apply(targets);
      },
    });
    this.signs = new PendingSigns(options.events);
    this.sudoBroker = new SudoBroker({ events: options.events });
    this.transports = parts.transports(() => this.sid());
    this.agents = new WinInstanceAgents({
      pipe: () => this.transports.instance(),
      create: (id, transport) => parts.createInstanceAgent(this.agentOptions(id, transport)),
      log: parts.log,
    });
    this.control = new WinSshControl({
      transport: this.transports.control(),
      targets: () => this.broker.targets(),
      request: (input) => this.broker.request(input),
      sudo: (input, onLink, signal) => this.sudoBroker.request(input, onLink, signal),
    });
    options.bridge.refusal = () => this.refusal();
    options.bridge.sudoRefusal = () => this.sudoRefusal();
  }

  /** The node as the entry point wants it: the routes, the instances with their sync, and the start and stop. */
  nodeSsh(): NodeSsh {
    const { sync, settled } = serialSync(() => this.reconcile(), this.parts.log);

    return {
      ssh: this.grantOptions(),
      sshManaged: this.sshManaged,
      sudo: { events: this.options.events, broker: this.sudoBroker },
      sshUsable: async () => this.pipe !== "" && (await this.cachedCheck()).ok,
      instances: withSync(this.options.instances, sync),
      skillsSettled: () => Promise.resolve(),
      sshdSettled: () => Promise.resolve(),
      start: () => this.start(sync),
      stop: async () => {
        await settled();
        await this.agents.closeAll();
        await this.control.stop().catch(() => {});
        await settledWithin(this.writing, CONFIG_STOP_WAIT_MS);
      },
    };
  }

  /** False with `install_ssh_config = false`. */
  private writesConfig(): boolean {
    return this.options.cfg.installSshConfig !== false;
  }

  private agentOptions(instanceId: string, transport: AgentTransport): InstanceAgentOptions {
    const { broker, grants, signs } = this;

    return {
      instanceId,
      transport,
      targets: () => broker.targets(),
      grants,
      connect: (pair) => broker.connect(pair),
      sign: (grantId, binding) => signs.forwarder(grantId, binding),
    };
  }

  private sid(): string {
    this.sidText ??= this.parts.sid();
    return this.sidText;
  }

  private async cachedCheck(): Promise<SshClientCheck> {
    if (this.cached && Date.now() - this.cached.at < CLIENT_CACHE_MS) return this.cached.result;
    return this.freshCheck();
  }

  private async freshCheck(): Promise<SshClientCheck> {
    const result = await this.parts.checkClient();
    this.cached = { at: Date.now(), result };
    return result;
  }

  /** The pipe part of the sudo setting gate. The elevate service is the other part (WinElevateStatus.ts). */
  private sudoRefusal(): Promise<string | undefined> {
    return Promise.resolve(this.pipe === "" ? "sudo requests are not ready on this node" : undefined);
  }

  private async refusal(): Promise<string | undefined> {
    if (this.pipe === "") return "SSH requests are not ready on this node";
    const result = await this.cachedCheck();
    return result.ok ? undefined : result.reason;
  }

  /**
   * The variables of an instance that has `sshRequests` or `sudoRequests` on: the control pipe, a token, and what the
   * instance may ask for, as the Linux unit has it. The pipe checks the kinds again with the token. With `sshRequests`,
   * the pipe of its SSH agent too. That name keeps its backslashes: Git Bash changes a value that starts with slashes.
   */
  private issueEnv = (instanceId: string, allow: InstanceAllow): Record<string, string> => {
    this.withToken.set(instanceId, { ...allow });
    const kinds = [allow.ssh ? "ssh" : "", allow.sudo ? "sudo" : ""].filter(Boolean);
    return {
      CLAUDE_RC_SSH_CONTROL: this.pipe,
      CLAUDE_RC_SSH_TOKEN: this.control.register(instanceId, allow),
      CLAUDE_RC_CONTROL_ALLOW: kinds.join(","),
      ...(allow.ssh ? { [AGENT_VARIABLE]: this.agents.open(instanceId) } : {}),
    };
  };

  /**
   * Narrows the token of each instance that turned a kind off or is gone, and says so. A token never widens here: an
   * instance that turns a kind on gets a new token when it starts again. Such a start can happen while this waits for an
   * agent to close. `wanted` is older than the new token then, so that token stays.
   */
  private async reconcile(): Promise<void> {
    const before = new Map(this.withToken);
    const wanted = allowOfEach(await this.options.instances.list());

    for (const [id, current] of before)
      if (this.withToken.get(id) === current) await this.keepOnly(id, current, wanted.get(id) ?? NOTHING);

    if ([...wanted.values()].some((allow) => allow.sudo)) await this.deploySudoSkill();
  }

  /** Narrows the token of one instance to what it still allows, when that is less than its token allows. */
  private async keepOnly(id: string, current: InstanceAllow, next: InstanceAllow): Promise<void> {
    const kept = { ssh: current.ssh && next.ssh, sudo: current.sudo && next.sudo };
    if (kept.ssh !== current.ssh || kept.sudo !== current.sudo) await this.narrow(id, current, kept);
  }

  /**
   * The sudo skill goes into the home of the service user, which is the user of every session, once an instance has
   * sudo requests on. It does not need the SSH client.
   */
  private async deploySudoSkill(): Promise<void> {
    const { cfg } = this.options;
    if (this.sudoSkillDeployed || cfg.installSkill === false) return;

    try {
      await this.parts.deploySkill(
        { home: cfg.serviceHome, path: cfg.servicePath, name: cfg.serviceUser },
        SUDO_SKILL_DIR,
      );
      this.sudoSkillDeployed = true;
    } catch (error) {
      this.parts.log(`sudo skill: cannot install: ${messageOf(error)}`);
    }
  }

  /** Waiting sudo requests end first, so that their sessions read the reason. Then the token loses the kinds. */
  private async narrow(id: string, current: InstanceAllow, kept: InstanceAllow): Promise<void> {
    const { events } = this.options;
    const sudoOff = current.sudo && !kept.sudo;
    if (sudoOff) this.sudoBroker.endInstance(id, SUDO_INSTANCE_OFF);
    this.setToken(id, kept);
    // The agent goes before the event: the hub then ends the grants, and a login that lost its grant would ask for a new one.
    if (!kept.ssh) await this.agents.close(id);
    if (current.ssh && !kept.ssh) events.publish("ssh.instance-off", { instanceId: id });
    if (sudoOff) events.publish("sudo.instance-off", { instanceId: id });
  }

  /** Keeps the token of an instance with what it now allows, or forgets it when it allows nothing. */
  private setToken(id: string, kept: InstanceAllow): void {
    if (kept.ssh || kept.sudo) {
      this.withToken.set(id, kept);
      this.control.update(id, kept);
    } else {
      this.withToken.delete(id);
      this.control.unregister(id);
    }
  }

  private grantOptions(): SshNodeOptions {
    const { dir } = this.options;
    const sid = () => this.sid();

    return {
      dir,
      broker: this.broker,
      grants: this.grants,
      signs: this.signs,
      grantPlatform: new WindowsGrantPlatform(dir, {
        get sid() {
          return sid();
        },
        checkClient: async () => {
          const result = await this.freshCheck();
          return result.ok ? { ok: true, sshPath: result.sshPath } : { ok: false, reason: result.reason };
        },
        agentTransport: (grantId) => this.transports.agent(grantId),
        runIcacls: this.parts.icacls,
      }),
      createAgent: this.parts.createAgent,
    };
  }

  /**
   * The skill goes into the home of the service user, which is the user of every session. It is written only when the
   * client works, because the skill sends a session to a feature that needs it.
   */
  private async deploySkill(): Promise<void> {
    const { cfg } = this.options;
    if (cfg.installSkill === false) return;
    if (!(await this.cachedCheck()).ok) return;

    try {
      await this.parts.deploySkill({ home: cfg.serviceHome, path: cfg.servicePath, name: cfg.serviceUser });
    } catch (error) {
      this.parts.log(`ssh skill: cannot install: ${messageOf(error)}`);
    }
  }

  private async start(sync: () => Promise<void>): Promise<void> {
    // An earlier start can have written the files, before the owner turned them off.
    if (!this.writesConfig()) this.writing = this.parts.clientConfig.remove();

    try {
      await this.openControl();
    } catch (error) {
      this.parts.log(`ssh: cannot start on this node: ${messageOf(error)}`);
      this.options.bridge.env = undefined;
      return;
    }

    await sync();
    await this.deploySkill();
  }

  /** Makes the private folder, removes old grant files and opens the control pipe. Then the instances can get a token. */
  private async openControl(): Promise<void> {
    const { dir, bridge } = this.options;
    await ensurePrivateFolder(dir, this.sid(), this.parts.icacls);
    const removed = await removeStaleGrantFiles(dir);
    if (removed > 0) this.parts.log(`ssh: removed ${removed} old grant files`);
    this.pipe = await this.control.start();
    bridge.env = this.issueEnv;
  }
}
