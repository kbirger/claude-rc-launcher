import { lstat, mkdir, chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import type { NodeEvents } from "../../hosts";
import type { Instance, Instances } from "../../instances";
import { SSH_RUN_DIR, runAsFor } from "../../instances";
import type { IdentityFor } from "../../shared/asuser";
import { HttpError } from "../../shared/HttpError";
import { bunRunner } from "../../shared/runner";
import { passwdDirectory } from "../../shared/users";
import type { UserDirectory } from "../../shared/users";
import { MANAGED_KEY_FILE } from "../constants";
import { defaultSshdReads } from "./commands";
import { LinuxGrantPlatform } from "./LinuxGrantPlatform";
import { LinuxSshdMachine } from "./LinuxSshdMachine";
import { SSH_SKILL, ensureSkill, skillVersion } from "./skill";
import type { SkillResult, SkillUser } from "./skill";
import { SshBroker } from "./SshBroker";
import { SshControl } from "./SshControl";
import { SshdDropin } from "./SshdDropin";
import { syncingInstances } from "./syncing";
import type { SshManagedOptions, SshNodeOptions } from "./types";

// The SSH parts of a Linux node, wired together: the broker, the grant routes, the managed target routes and one
// control socket for each instance that opted in. The node does not remember grants across a restart, so a start
// removes the files that a grant left in the folders of the instances. A Windows node has its own wiring in
// winwiring.ts, which only the Windows entry point imports.

/**
 * The files of a grant, and the sockets left in the staging folder `.stage`. The control socket of an instance also ends
 * in `.sock`, but it is made after the clean-up.
 */
const GRANT_FILE_RE = /\.(sock|config|known_hosts|pub)$/;

export interface NodeSshOptions {
  cfg: Config;
  instances: Instances;
  events: NodeEvents;
  /** The top folder for SSH files. Default: `/run/claude-rc-ssh`. Tests give a temporary folder. */
  dir?: string;
  /** The accounts of the machine. Default: `/etc/passwd`. */
  users?: UserDirectory;
  /** Whether the node runs as root, so it can switch to another user. Default: the uid is 0. */
  isRoot?: () => boolean;
  /** Changes the owner of a path. For tests. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** One line for each failure. Default: `console.error`. */
  log?: (line: string) => void;
  /**
   * Puts the `ssh-access` skill into the home of a user. Default: `ensureSkill` with the real runner. Under test it has
   * no default, because the default writes into a real home. `skillContent` names its version, for tests.
   */
  deploySkill?: (user: SkillUser) => Promise<SkillResult>;
  /** The text of the skill. A change makes the node deploy it again. Default: the skill of the launcher. */
  skillContent?: () => string;
  /**
   * Linux only: the sshd drop-in, for the check at start and before a managed install. Default: the sshd of the
   * machine. Under test it has no default: the start does not check, and the managed routes refuse the check.
   */
  sshd?: SshdDropin;
}

export interface NodeSsh {
  /** The grant routes. Missing on a Windows node that has SSH turned off: the routes answer 501 there. */
  ssh?: SshNodeOptions;
  /** Whether SSH requests work now. The settings help follows it. */
  sshUsable: () => Promise<boolean>;
  /** The managed target routes. Every node has them. */
  sshManaged: SshManagedOptions;
  /** The instances of the node. A change to one of them updates the control sockets before the call returns. */
  instances: Instances;
  /** Removes the files that a grant left and opens the control sockets of the opted-in instances. */
  start(): Promise<void>;
  /** Closes the control sockets. */
  stop(): Promise<void>;
  /** Resolves when the skill deployments that are queued now are done. For tests and shutdown. */
  skillsSettled(): Promise<void>;
  /** Resolves when the sshd check of the start is done. The start does not wait for it. For tests and shutdown. */
  sshdSettled(): Promise<void>;
}

/** Builds the SSH parts of a node. The entry point picks one: `createNodeSsh` on Linux, `createWindowsSsh` on Windows. */
export type NodeSshFactory = (options: NodeSshOptions) => NodeSsh;

/** The SSH parts of a Linux node. It always has the grant routes. */
export type LinuxNodeSsh = NodeSsh & { ssh: SshNodeOptions };

/** The identity of an account of the machine: its home and a uid and gid that are always set. Rejects an unknown account with a 400. */
export function accountIdentity(
  cfg: Config,
  users: UserDirectory,
  isRoot: () => boolean,
  ownUid: () => number | undefined,
): IdentityFor {
  return async (account) => {
    const systemUser = account === undefined ? undefined : await users.lookup(account);
    if (!systemUser) throw new HttpError(400, "unknown user");
    const { home, path } = runAsFor(cfg, systemUser);
    if (isRoot()) return { home, path, uid: systemUser.uid, gid: systemUser.gid };
    // Not root: the node can run a command only as itself. A uid that is not set would mean the node user, so any other account is refused.
    if (ownUid() === systemUser.uid) return { home, path };
    throw new HttpError(400, "this node cannot run as that account");
  };
}

/**
 * Removes the grant files in `<dir>/*`/. It looks at each path with lstat and never follows a link: a link that
 * looks like a grant file is removed itself, and a folder that is a link is left alone.
 */
export async function removeGrantFiles(dir: string): Promise<void> {
  const isRealDirectory = async (path: string) => {
    try {
      return (await lstat(path)).isDirectory();
    } catch {
      return false;
    }
  };

  if (!(await isRealDirectory(dir))) return;

  for (const folder of await readdir(dir)) {
    const folderPath = join(dir, folder);
    if (!(await isRealDirectory(folderPath))) continue;

    for (const name of await readdir(folderPath)) {
      if (!GRANT_FILE_RE.test(name)) continue;
      const path = join(folderPath, name);
      if (await isRealDirectory(path)) continue;
      await rm(path, { force: true });
    }
  }
}

/** The SSH wiring of a Linux node. SSH requests always work there, so `sshUsable` always resolves true. */
export function createNodeSsh(options: NodeSshOptions): LinuxNodeSsh {
  // `start` removes grant files below the folder. A test that forgets the folder would reach the live one of the machine.
  if (process.env.NODE_ENV === "test" && options.dir === undefined)
    throw new Error("createNodeSsh needs a dir under test: the default folder is the live one of the machine");
  // The default deployer writes into the home of a real user. A test that forgets to inject one would reach it.
  if (process.env.NODE_ENV === "test" && options.deploySkill === undefined && options.cfg.installSkill !== false)
    throw new Error("createNodeSsh needs a deploySkill under test: the default writes into a real home");
  const { cfg, events } = options;
  const dir = options.dir ?? SSH_RUN_DIR;
  const users = options.users ?? passwdDirectory();
  const isRoot = options.isRoot ?? (() => process.getuid?.() === 0);
  const log =
    options.log ??
    ((line: string) => {
      console.error(line);
    });
  const sshd = options.sshd ?? (process.env.NODE_ENV === "test" ? undefined : new SshdDropin(new LinuxSshdMachine()));
  const managedIdentity = accountIdentity(cfg, users, isRoot, () => process.getuid?.());

  const sshManaged: SshManagedOptions = {
    identityFor: managedIdentity,
    sshdReads: defaultSshdReads(managedIdentity, isRoot, sshd),
  };

  const broker = new SshBroker({ events });
  const owners = new Map<string, { uid: number; gid: number }>();
  const controls = new Map<string, SshControl>();
  let chain: Promise<void> = Promise.resolve();
  let skillChain: Promise<void> = Promise.resolve();
  /** The sshd check of the start. It runs in the background: a slow `sshd -T` must not delay the listener. */
  let sshdCheck: Promise<void> = Promise.resolve();
  /** The version of the skill that each user got in this process. A failure is not recorded, so the next reconcile tries again. */
  const skillDone = new Map<string, string>();
  const skillText = options.skillContent ?? (() => SSH_SKILL);
  const deploySkill =
    options.deploySkill ?? ((user: SkillUser) => ensureSkill(user, { run: bunRunner, log, content: skillText() }));
  const identityOf = accountIdentity(cfg, users, isRoot, () => process.getuid?.());

  /** The uid and gid of the user that an instance runs as. Undefined when the account is not in the passwd file. */
  async function ownerOf(instance: Instance): Promise<{ uid: number; gid: number } | undefined> {
    const account = instance.user ?? (cfg.scope === "user" ? undefined : cfg.serviceUser);

    if (account === undefined) {
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      return uid === undefined || gid === undefined ? undefined : { uid, gid };
    }

    const systemUser = await users.lookup(account);
    return systemUser ? { uid: systemUser.uid, gid: systemUser.gid } : undefined;
  }

  /**
   * Queues the skill for the default user and for the user of each instance, in the background. A user that has the
   * current version gets nothing. It never throws and never blocks: a failure is one log line with the user name.
   */
  function scheduleSkills(list: Instance[]): void {
    if (cfg.installSkill === false) return;
    const accounts = new Set<string | undefined>([cfg.scope === "user" ? undefined : cfg.serviceUser]);
    for (const instance of list) accounts.add(instance.user ?? (cfg.scope === "user" ? undefined : cfg.serviceUser));
    const version = skillVersion(skillText());

    for (const account of accounts) {
      const name = account ?? "the node user";
      if (skillDone.get(name) === version) continue;
      // Marked at once: a second reconcile does not queue the same user again. A failure removes the mark.
      skillDone.set(name, version);

      skillChain = skillChain.then(async () => {
        try {
          const identity =
            account === undefined ? { home: cfg.serviceHome, path: cfg.servicePath } : await identityOf(account);
          const result = await deploySkill({ ...identity, name });
          if (result === "failed") skillDone.delete(name);
        } catch (error) {
          skillDone.delete(name);
          log(
            `ssh skill for ${name}: cannot install: ${error instanceof Error ? error.message : String(error)}; will retry at the next instance change`,
          );
        }
      });
    }
  }

  async function reconcile(): Promise<void> {
    const list = await options.instances.list();
    scheduleSkills(list);
    owners.clear();
    const wanted = new Map<string, Instance>();

    for (const instance of list) {
      const owner = await ownerOf(instance);
      if (owner) owners.set(instance.id, owner);
      if (instance.settings?.sshRequests === true) wanted.set(instance.id, instance);
    }

    for (const [id, control] of controls) {
      if (wanted.has(id)) continue;
      controls.delete(id);

      try {
        await control.stop();
      } catch (error) {
        log(`ssh control of ${id}: cannot stop: ${error instanceof Error ? error.message : String(error)}`);
      }

      // The instance opted out or was deleted: the hub ends the grants of its sessions.
      events.emit({ type: "ssh.instance-off", instanceId: id });
    }

    for (const id of wanted.keys()) {
      if (controls.has(id)) continue;
      const owner = owners.get(id);
      let control: SshControl | undefined;

      try {
        // The top folder belongs to the node: an instance user can enter it but cannot list it.
        await mkdir(dir, { recursive: true });
        await chmod(dir, 0o711);
        control = new SshControl({
          dir,
          instanceId: id,
          ...(owner ?? {}),
          ...(options.chown ? { chown: options.chown } : {}),
          targets: () => broker.targets(),
          request: (input) => broker.request(input),
        });
        await control.start();
        controls.set(id, control);
      } catch (error) {
        // A failed start cleans up after itself. The stop makes sure of it.
        await control?.stop().catch(() => {});
        log(`ssh control of ${id}: cannot start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * A node that was installed before the drop-in existed has an sshd that does not read the dedicated key file. Then
   * each new managed Linux target on it fails, so the start says it once. It needs root, because `sshd -T` reads the
   * host keys. It never throws: a failed check is one log line too.
   */
  async function checkSshd(): Promise<void> {
    if (!sshd || !isRoot()) return;

    try {
      if (!(await sshd.check()).reads)
        log(
          `ssh: sshd does not read ~/.ssh/${MANAGED_KEY_FILE}, so a new managed Linux target on this node fails. Run on this machine: sudo claude-rc node sshd install`,
        );
    } catch (error) {
      // "Nothing was changed." belongs to the install text. The start changes nothing anyway.
      const detail = (error instanceof Error ? error.message : String(error))
        .replace(/\s*Nothing was changed\.\s*$/, "")
        .replace(/\.$/, "");
      log(
        `ssh: cannot check that sshd reads ~/.ssh/${MANAGED_KEY_FILE}: ${detail}. To check by hand, run: sudo claude-rc node sshd check`,
      );
    }
  }

  /** One reconcile at a time. It never throws: a failure is one log line. */
  function sync(): Promise<void> {
    chain = chain.then(async () => {
      try {
        await reconcile();
      } catch (error) {
        log(`ssh controls: cannot update: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    return chain;
  }

  // A change that works updates the control sockets before the answer goes out.
  const instances = syncingInstances(options.instances, sync);

  const ssh: SshNodeOptions = {
    dir,
    events,
    broker,
    ...(options.chown ? { chown: options.chown } : {}),
    grantPlatform: new LinuxGrantPlatform({
      dir,
      resolveUser: (instanceId) => owners.get(instanceId),
      ...(options.chown ? { chown: options.chown } : {}),
    }),
  };

  return {
    ssh,
    sshManaged,
    sshUsable: () => Promise.resolve(true),
    instances,
    skillsSettled: () => skillChain,
    sshdSettled: () => sshdCheck,
    async start() {
      // The default user gets the skill also when the list of instances fails.
      scheduleSkills([]);

      try {
        await removeGrantFiles(dir);
      } catch (error) {
        log(`ssh: cannot remove old grant files: ${error instanceof Error ? error.message : String(error)}`);
      }

      await sync();
      // checkSshd never throws, so nobody needs to wait for it.
      sshdCheck = checkSshd();
    },
    async stop() {
      await chain;
      await sshdCheck;

      for (const [id, control] of controls) {
        controls.delete(id);
        await control.stop().catch(() => {});
      }
    },
  };
}
