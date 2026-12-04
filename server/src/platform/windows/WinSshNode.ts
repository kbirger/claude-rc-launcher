import { bunRunner } from "../../shared/runner";
import { SSH_SKILL, SshBroker, ensureSkill, serialSync, withSync } from "../../ssh";
import type { AgentTransport, NodeSsh, SkillUser, SshManagedRoutes, SshNodeOptions } from "../../ssh";
import { newPipeName, pipeTransport, currentUserSid } from "./pipe";
import type { WindowsSshOptions } from "./ssh";
import { checkSshClientHere } from "./sshclient";
import type { SshClientCheck } from "./sshclient";
import { ensurePrivateFolder, removeStaleGrantFiles } from "./sshfiles";
import { WindowsGrantPlatform } from "./WindowsGrantPlatform";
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
  private readonly log: (line: string) => void;
  private readonly check: () => Promise<SshClientCheck>;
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
    private readonly sshManaged: SshManagedRoutes,
  ) {
    this.log =
      options.log ??
      ((line: string) => {
        console.error(line);
      });
    this.check = options.winClient ?? (() => checkSshClientHere());
    this.broker = new SshBroker({ events: options.events });
    this.transports = options.winTransports ?? {
      control: () => pipeTransport({ name: newPipeName("control"), sid: this.sid() }),
      agent: (_grantId: string) => pipeTransport({ name: newPipeName("agent"), sid: this.sid() }),
    };
    this.control = new WinSshControl({
      transport: this.transports.control(),
      targets: () => this.broker.targets(),
      request: (input) => this.broker.request(input),
    });
    options.bridge.refusal = () => this.refusal();
  }

  /** The node as the entry point wants it: the routes, the instances with their sync, and the start and stop. */
  nodeSsh(): NodeSsh {
    const { sync, settled } = serialSync(() => this.reconcile(), this.log);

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
    this.sidText ??= (this.options.winSid ?? currentUserSid)();
    return this.sidText;
  }

  private async cachedCheck(): Promise<SshClientCheck> {
    if (this.cached && Date.now() - this.cached.at < CLIENT_CACHE_MS) return this.cached.result;
    return this.freshCheck();
  }

  private async freshCheck(): Promise<SshClientCheck> {
    const result = await this.check();
    this.cached = { at: Date.now(), result };
    return result;
  }

  private async refusal(): Promise<string | undefined> {
    if (this.pipe === "") return "SSH requests are not ready on this node";
    const result = await this.cachedCheck();
    return result.ok ? undefined : result.reason;
  }

  /** The variables of an instance that has `sshRequests` on: the control pipe and a token. */
  private issueEnv = (instanceId: string): Record<string, string> => {
    this.withToken.add(instanceId);
    return { CLAUDE_RC_SSH_CONTROL: this.pipe, CLAUDE_RC_SSH_TOKEN: this.control.register(instanceId) };
  };

  /** Takes the token of each instance that turned the setting off or is gone, and says so. */
  private async reconcile(): Promise<void> {
    const list = await this.options.instances.list();
    const wanted = new Set(list.filter((item) => item.settings?.sshRequests === true).map((item) => item.id));

    for (const id of [...this.withToken]) {
      if (wanted.has(id)) continue;
      this.withToken.delete(id);
      this.control.unregister(id);
      this.options.events.emit({ type: "ssh.instance-off", instanceId: id });
    }
  }

  private grantOptions(): SshNodeOptions {
    const { dir, events, winIcacls } = this.options;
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
        ...(winIcacls ? { runIcacls: winIcacls } : {}),
      }),
    };
  }

  /**
   * The skill goes into the home of the service user, which is the user of every session. It is written only when the
   * client works, because the skill sends a session to a feature that needs it. A test must give its own deployer.
   */
  private async deploySkill(): Promise<void> {
    const { cfg, deploySkill, skillContent } = this.options;
    if (cfg.installSkill === false) return;
    if (deploySkill === undefined && process.env.NODE_ENV === "test") return;
    if (!(await this.cachedCheck()).ok) return;
    const deploy =
      deploySkill ??
      ((user: SkillUser) =>
        ensureSkill(user, { run: bunRunner, log: this.log, content: (skillContent ?? (() => SSH_SKILL))() }));

    try {
      await deploy({ home: cfg.serviceHome, path: cfg.servicePath, name: cfg.serviceUser });
    } catch (error) {
      this.log(`ssh skill: cannot install: ${messageOf(error)}`);
    }
  }

  private async start(sync: () => Promise<void>): Promise<void> {
    try {
      await this.openControl();
    } catch (error) {
      this.log(`ssh: cannot start on this node: ${messageOf(error)}`);
      this.options.bridge.env = undefined;
      return;
    }

    await sync();
    await this.deploySkill();
  }

  /** Makes the private folder, removes old grant files and opens the control pipe. Then the instances can get a token. */
  private async openControl(): Promise<void> {
    const { dir, winIcacls, bridge } = this.options;
    await ensurePrivateFolder(dir, this.sid(), winIcacls);
    const removed = await removeStaleGrantFiles(dir);
    if (removed > 0) this.log(`ssh: removed ${removed} old grant files`);
    this.pipe = await this.control.start();
    bridge.env = this.issueEnv;
  }
}
