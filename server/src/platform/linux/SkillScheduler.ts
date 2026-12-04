import type { Config } from "../../config";
import type { Instance } from "../../instances";
import type { IdentityFor } from "../../shared/asuser";
import { skillVersion } from "../../ssh";
import type { NodeSshOptions } from "../../ssh";
import { SUDO_SKILL, SUDO_SKILL_DIR } from "../../sudo";

export interface SkillSchedulerOptions {
  cfg: Config;
  log: (line: string) => void;
  identityOf: IdentityFor;
  deploySkill: NonNullable<NodeSshOptions["deploySkill"]>;
  skillText: () => string;
}

/** One user that waits for one skill. `dir` is undefined for the ssh skill. */
interface SkillTarget {
  account: string | undefined;
  name: string;
  key: string;
  label: string;
  dir: string | undefined;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Queues the ssh skill and the sudo skill for the users of a node, in the background. A user that has the current
 * version of a skill gets nothing. It never throws and never blocks: a failure is one log line with the user name.
 */
export class SkillScheduler {
  private chain: Promise<void> = Promise.resolve();
  /** The version of the skill that each user got in this process. A failure is not recorded, so the next call tries again. */
  private readonly done = new Map<string, string>();

  constructor(private readonly options: SkillSchedulerOptions) {}

  /** Ends when every queued deployment has ended. */
  settled(): Promise<void> {
    return this.chain;
  }

  /** Queues the skills for the default user and for the user of each instance. */
  schedule(list: Instance[]): void {
    if (this.options.cfg.installSkill === false) return;
    const sshAccounts = new Set<string | undefined>([this.serviceAccount()]);
    for (const instance of list) sshAccounts.add(this.accountOf(instance));
    // The sudo skill goes only to the users of instances that have sudo requests on.
    const sudoAccounts = new Set<string | undefined>();

    for (const instance of list) {
      if (instance.settings?.sudoRequests === true) sudoAccounts.add(this.accountOf(instance));
    }

    this.queue(sshAccounts, "ssh", undefined, skillVersion(this.options.skillText()));
    this.queue(sudoAccounts, "sudo", SUDO_SKILL_DIR, skillVersion(SUDO_SKILL));
  }

  private serviceAccount(): string | undefined {
    return this.options.cfg.scope === "user" ? undefined : this.options.cfg.serviceUser;
  }

  private accountOf(instance: Instance): string | undefined {
    return instance.user ?? this.serviceAccount();
  }

  /** Queues one skill for each account that has not got the current version of it. */
  private queue(accounts: Set<string | undefined>, label: string, dir: string | undefined, version: string): void {
    for (const account of accounts) {
      const name = account ?? "the node user";
      // The ssh skill keeps its plain key. The sudo skill has a prefix, so a user can have both.
      const key = dir === undefined ? name : `${dir}:${name}`;
      if (this.done.get(key) === version) continue;
      // Marked at once: a second reconcile does not queue the same user again. A failure removes the mark.
      this.done.set(key, version);
      this.chain = this.chain.then(() => this.deploy({ account, name, key, label, dir }));
    }
  }

  private async deploy(target: SkillTarget): Promise<void> {
    const { account, name, key, label, dir } = target;

    try {
      const identity = account === undefined ? this.nodeIdentity() : await this.options.identityOf(account);
      const result = await this.options.deploySkill({ ...identity, name }, dir);
      if (result === "failed") this.done.delete(key);
    } catch (error) {
      this.done.delete(key);
      this.options.log(
        `${label} skill for ${name}: cannot install: ${messageOf(error)}; will retry at the next instance change`,
      );
    }
  }

  private nodeIdentity(): { home: string; path: string } {
    return { home: this.options.cfg.serviceHome, path: this.options.cfg.servicePath };
  }
}
