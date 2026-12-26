import type { IdentityFor } from "../../shared/asuser";
import { HostPlatform } from "../../shared/HostPlatform";
import type { UserDirectory } from "../../shared/users";
import { GrantTable, PendingSigns, SshBroker, accountRunAs, dropinSshdReads, serialSync, withSync } from "../../ssh";
import type {
  GrantAgentFactory,
  NodeSsh,
  NodeSshOptions,
  ScriptRunner,
  SshManagedRoutes,
  SshNodeOptions,
  SshdDropin,
} from "../../ssh";
import { SudoBroker } from "../../sudo";
import type { SudoNodeOptions } from "../../sudo";
import { LinuxGrantPlatform } from "./LinuxGrantPlatform";
import type { SshControlFactory } from "./LinuxSshControl";
import { LinuxSshControls } from "./LinuxSshControls";
import { SkillScheduler } from "./SkillScheduler";
import { accountIdentity, removeGrantFiles } from "./ssh";
import { SshdReadCheck } from "./SshdReadCheck";

// The SSH parts of a Linux node, wired together: the broker, the grant routes, the managed target routes and one
// control socket for each instance that opted in. The node does not remember grants across a restart, so a start
// removes the files that a grant left in the folders of the instances. A Windows node has its own wiring in
// platform/windows/, which only the Windows entry point reaches.

/** The SSH parts of a Linux node. It always has the grant routes. */
export type LinuxSshWiring = NodeSsh & { ssh: SshNodeOptions; sudo: SudoNodeOptions };

/** The parts of the machine that the SSH wiring touches. wiring.ts gives those of this machine. */
export interface LinuxSshParts {
  /** The top folder for SSH files. */
  dir: string;
  users: UserDirectory;
  isRoot: () => boolean;
  /** One line for each failure. */
  log: (line: string) => void;
  /** The sshd drop-in. `undefined`: the start does not check, and the managed routes refuse the check. */
  sshd: SshdDropin | undefined;
  deploySkill: NonNullable<NodeSshOptions["deploySkill"]>;
  skillText: () => string;
  runScript: ScriptRunner;
  /** Makes the agent of a grant: a Unix socket in the folder of the instance. */
  createAgent: GrantAgentFactory;
  /** Makes the control socket of an instance. */
  createControl: SshControlFactory;
}

/** The SSH wiring of a Linux node. SSH requests always work there, so `sshUsable` always resolves true. */
export class LinuxNodeSsh {
  private readonly identityOf: IdentityFor;
  private readonly broker: SshBroker;
  private readonly grants = new GrantTable();
  private readonly signs: PendingSigns;
  private readonly sudoBroker: SudoBroker;
  private readonly skills: SkillScheduler;
  private readonly controls: LinuxSshControls;
  private readonly sshdCheck: SshdReadCheck;
  /** The sshd check of the start. It runs in the background: a slow `sshd -T` must not delay the listener. */
  private checking: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: NodeSshOptions,
    private readonly parts: LinuxSshParts,
  ) {
    const { cfg, events } = options;
    const { dir, users, isRoot, log, sshd, deploySkill, skillText } = parts;
    this.identityOf = accountIdentity(cfg, users, isRoot, () => process.getuid?.());
    this.broker = new SshBroker({ events });
    this.signs = new PendingSigns(events);
    this.sudoBroker = new SudoBroker({ events });
    this.skills = new SkillScheduler({ cfg, log, identityOf: this.identityOf, deploySkill, skillText });
    this.controls = new LinuxSshControls({
      cfg,
      users,
      dir,
      events,
      broker: this.broker,
      sudoBroker: this.sudoBroker,
      log,
      createControl: parts.createControl,
      ...this.chown(),
    });
    this.sshdCheck = new SshdReadCheck(sshd, isRoot, log);
  }

  /** The node as the entry point wants it: the routes, the instances with their sync, and the start and stop. */
  nodeSsh(): LinuxSshWiring {
    // One reconcile at a time. It never throws: a failure is one log line.
    const { sync, settled } = serialSync(() => this.reconcile(), this.parts.log);

    return {
      ssh: this.grantOptions(),
      sudo: { events: this.options.events, broker: this.sudoBroker },
      sshManaged: this.managedRoutes(),
      sshUsable: () => Promise.resolve(true),
      // A change that works updates the control sockets before the answer goes out.
      instances: withSync(this.options.instances, sync),
      skillsSettled: () => this.skills.settled(),
      sshdSettled: () => this.checking,
      start: () => this.start(sync),
      stop: async () => {
        await settled();
        await this.checking;
        await this.controls.stopAll();
      },
    };
  }

  private chown(): Pick<NodeSshOptions, "chown"> {
    return this.options.chown ? { chown: this.options.chown } : {};
  }

  private grantOptions(): SshNodeOptions {
    const { dir } = this.parts;
    const chown = this.chown();

    return {
      dir,
      broker: this.broker,
      grants: this.grants,
      signs: this.signs,
      ...chown,
      grantPlatform: new LinuxGrantPlatform({ dir, resolveUser: (id) => this.controls.owners.get(id), ...chown }),
      createAgent: this.parts.createAgent,
    };
  }

  /** The user switch of the instances, the sshd check of the drop-in and the host key of sshd. */
  private managedRoutes(): SshManagedRoutes {
    return {
      runAs: accountRunAs(this.identityOf, this.parts.runScript),
      sshdReads: dropinSshdReads(this.identityOf, this.parts.isRoot, this.parts.sshd),
      hostKeyFile: HostPlatform.current().sshHostKeyFile,
    };
  }

  private async reconcile(): Promise<void> {
    const list = await this.options.instances.list();
    this.skills.schedule(list);
    await this.controls.reconcile(list);
  }

  private async start(sync: () => Promise<void>): Promise<void> {
    const { dir, log } = this.parts;
    // The default user gets the skill also when the list of instances fails.
    this.skills.schedule([]);

    try {
      await removeGrantFiles(dir);
    } catch (error) {
      log(`ssh: cannot remove old grant files: ${error instanceof Error ? error.message : String(error)}`);
    }

    await sync();
    // The check never throws, so nobody needs to wait for it.
    this.checking = this.sshdCheck.run();
  }
}
