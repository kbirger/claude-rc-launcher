import { SshBroker, serialSync, withSync } from "../../ssh";
import type { AgentTransport, NodeSsh, SshManagedRoutes, SshNodeOptions } from "../../ssh";
import type { WindowsSshOptions, WinSshParts } from "./ssh";
import type { SshClientCheck } from "./sshclient";
import { ensurePrivateFolder, removeStaleGrantFiles } from "./sshfiles";
import { WindowsGrantPlatform } from "./WindowsGrantPlatform";
import type { InstanceAllow } from "./WinSshBridge";
import { WinSshControl } from "./WinSshControl";

/** How long the result of the client check stays valid for the settings help and for a change of the setting. */
export const CLIENT_CACHE_MS = 30_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The SSH wiring of a Windows node that offers SSH requests. The agent of a grant is a named pipe, the files have
 * access lists, and the control channel is one named pipe with a token for each instance (WinSshControl.ts). Every grant
 * checks the client again.
 */
export class WinSshNode {
  private readonly broker: SshBroker;
  private readonly transports: { control: () => AgentTransport; agent: (grantId: string) => AgentTransport };
  private readonly control: WinSshControl;
  /** The instances that have a token, so that one that turns the setting off can be reported. */
  private readonly withToken = new Set<string>();
  private sidText: string | undefined;
  private cached: { at: number; result: SshClientCheck } | undefined;
  /** Set only after the control pipe is open, so no instance gets an empty pipe name. */
  private pipe = "";

  constructor(
    private readonly options: WindowsSshOptions,
    private readonly parts: WinSshParts,
    private readonly sshManaged: SshManagedRoutes,
  ) {
    this.broker = new SshBroker({ events: options.events });
    this.transports = parts.transports(() => this.sid());
    this.control = new WinSshControl({
      transport: this.transports.control(),
      targets: () => this.broker.targets(),
      request: (input) => this.broker.request(input),
    });
    options.bridge.refusal = () => this.refusal();
  }

  /** The node as the entry point wants it: the routes, the instances with their sync, and the start and stop. */
  nodeSsh(): NodeSsh {
    const { sync, settled } = serialSync(() => this.reconcile(), this.parts.log);

    return {
      ssh: this.grantOptions(),
      sshManaged: this.sshManaged,
      sshUsable: async () => this.pipe !== "" && (await this.cachedCheck()).ok,
      instances: withSync(this.options.instances, sync),
      skillsSettled: () => Promise.resolve(),
      sshdSettled: () => Promise.resolve(),
      start: () => this.start(sync),
      stop: async () => {
        await settled();
        await this.control.stop().catch(() => {});
      },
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

  private async refusal(): Promise<string | undefined> {
    if (this.pipe === "") return "SSH requests are not ready on this node";
    const result = await this.cachedCheck();
    return result.ok ? undefined : result.reason;
  }

  /**
   * The variables of an instance that has `sshRequests` or `sudoRequests` on: the control pipe, a token, and what the
   * instance may ask for, as the Linux unit has it. The pipe checks the kinds again with the token.
   */
  private issueEnv = (instanceId: string, allow: InstanceAllow): Record<string, string> => {
    this.withToken.add(instanceId);
    const kinds = [allow.ssh ? "ssh" : "", allow.sudo ? "sudo" : ""].filter(Boolean);
    return {
      CLAUDE_RC_SSH_CONTROL: this.pipe,
      CLAUDE_RC_SSH_TOKEN: this.control.register(instanceId, allow),
      CLAUDE_RC_CONTROL_ALLOW: kinds.join(","),
    };
  };

  /** Takes the token of each instance that turned the setting off or is gone, and says so. */
  private async reconcile(): Promise<void> {
    const list = await this.options.instances.list();
    const wanted = new Set(list.filter((item) => item.settings?.sshRequests === true).map((item) => item.id));

    for (const id of [...this.withToken]) {
      if (wanted.has(id)) continue;
      this.withToken.delete(id);
      this.control.unregister(id);
      this.options.events.publish("ssh.instance-off", { instanceId: id });
    }
  }

  private grantOptions(): SshNodeOptions {
    const { dir, events } = this.options;
    const sid = () => this.sid();

    return {
      dir,
      events,
      broker: this.broker,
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
