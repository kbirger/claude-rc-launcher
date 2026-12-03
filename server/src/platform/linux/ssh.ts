import { lstat, mkdir, chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import type { Instance } from "../../instances";
import type { IdentityFor } from "../../shared/asuser";
import { HostPlatform } from "../../shared/HostPlatform";
import { HttpError } from "../../shared/HttpError";
import { bunRunner } from "../../shared/runner";
import type { UserDirectory } from "../../shared/users";
import {
  MANAGED_KEY_FILE,
  SSH_SKILL,
  SshBroker,
  SshdDropin,
  defaultRunAs,
  defaultSshdReads,
  ensureSkill,
  skillVersion,
  serialSync,
  withSync,
} from "../../ssh";
import type { NodeSsh, NodeSshOptions, SkillUser, SshManagedRoutes, SshNodeOptions } from "../../ssh";
import { SUDO_SKILL, SUDO_SKILL_DIR, SudoBroker } from "../../sudo";
import type { SudoNodeOptions } from "../../sudo";
import { switchedIdentity } from "./asuser";
import { LinuxGrantPlatform } from "./LinuxGrantPlatform";
import { LinuxSshControl } from "./LinuxSshControl";
import { LinuxSshdMachine } from "./LinuxSshdMachine";
import { runAsFor, SSH_RUN_DIR } from "./unit";
import { passwdDirectory } from "./users";

// The SSH parts of a Linux node, wired together: the broker, the grant routes, the managed target routes and one
// control socket for each instance that opted in. The node does not remember grants across a restart, so a start
// removes the files that a grant left in the folders of the instances. A Windows node has its own wiring in
// platform/windows/ssh.ts, which only the Windows entry point reaches.

/**
 * The files of a grant, and the sockets left in the staging folder `.stage`. The control socket of an instance also ends
 * in `.sock`, but it is made after the clean-up.
 */
const GRANT_FILE_RE = /\.(sock|config|known_hosts|pub)$/;

/** The reason that a waiting sudo request gets when its instance turns sudo requests off or is deleted. */
const SUDO_INSTANCE_OFF = "the instance stopped sudo requests";

/** The SSH parts of a Linux node. It always has the grant routes. */
export type LinuxNodeSsh = NodeSsh & { ssh: SshNodeOptions; sudo: SudoNodeOptions };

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
    if (isRoot()) return switchedIdentity({ home, path }, systemUser.uid, systemUser.gid);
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
export function createLinuxSsh(options: NodeSshOptions): LinuxNodeSsh {
  // `start` removes grant files below the folder. A test that forgets the folder would reach the live one of the machine.
  if (process.env.NODE_ENV === "test" && options.dir === undefined)
    throw new Error("createLinuxSsh needs a dir under test: the default folder is the live one of the machine");
  // The default deployer writes into the home of a real user. A test that forgets to inject one would reach it.
  if (process.env.NODE_ENV === "test" && options.deploySkill === undefined && options.cfg.installSkill !== false)
    throw new Error("createLinuxSsh needs a deploySkill under test: the default writes into a real home");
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

  // The managed routes have no defaults, so the wiring gives what a Linux node used: the user switch of the
  // instances, the sshd check of the drop-in and the host key of sshd.
  const sshManaged: SshManagedRoutes = {
    runAs: defaultRunAs(managedIdentity),
    sshdReads: defaultSshdReads(managedIdentity, isRoot, sshd),
    hostKeyFile: HostPlatform.current().sshHostKeyFile,
  };

  const broker = new SshBroker({ events });
  const sudoBroker = new SudoBroker({ events });
  const owners = new Map<string, { uid: number; gid: number }>();
  const controls = new Map<string, { control: LinuxSshControl; allow: { ssh: boolean; sudo: boolean } }>();
  let skillChain: Promise<void> = Promise.resolve();
  /** The sshd check of the start. It runs in the background: a slow `sshd -T` must not delay the listener. */
  let sshdCheck: Promise<void> = Promise.resolve();
  /** The version of the skill that each user got in this process. A failure is not recorded, so the next reconcile tries again. */
  const skillDone = new Map<string, string>();
  const skillText = options.skillContent ?? (() => SSH_SKILL);
  const deploySkill =
    options.deploySkill ??
    ((user: SkillUser, dir?: string) =>
      ensureSkill(
        user,
        dir === SUDO_SKILL_DIR
          ? { run: bunRunner, log, content: SUDO_SKILL, dir }
          : { run: bunRunner, log, content: skillText() },
      ));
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
    const accountOf = (instance: Instance) => instance.user ?? (cfg.scope === "user" ? undefined : cfg.serviceUser);
    const sshAccounts = new Set<string | undefined>([cfg.scope === "user" ? undefined : cfg.serviceUser]);
    for (const instance of list) sshAccounts.add(accountOf(instance));
    // The sudo skill goes only to the users of instances that have sudo requests on.
    const sudoAccounts = new Set<string | undefined>();
    for (const instance of list) if (instance.settings?.sudoRequests === true) sudoAccounts.add(accountOf(instance));

    queueSkill(sshAccounts, "ssh", undefined, skillVersion(skillText()));
    queueSkill(sudoAccounts, "sudo", SUDO_SKILL_DIR, skillVersion(SUDO_SKILL));
  }

  /** Queues one skill for each account that has not got the current version of it. */
  function queueSkill(
    accounts: Set<string | undefined>,
    label: string,
    dir: string | undefined,
    version: string,
  ): void {
    for (const account of accounts) {
      const name = account ?? "the node user";
      // The ssh skill keeps its plain key. The sudo skill has a prefix, so a user can have both.
      const key = dir === undefined ? name : `${dir}:${name}`;
      if (skillDone.get(key) === version) continue;
      // Marked at once: a second reconcile does not queue the same user again. A failure removes the mark.
      skillDone.set(key, version);

      skillChain = skillChain.then(async () => {
        try {
          const identity =
            account === undefined ? { home: cfg.serviceHome, path: cfg.servicePath } : await identityOf(account);
          const result = await deploySkill({ ...identity, name }, dir);
          if (result === "failed") skillDone.delete(key);
        } catch (error) {
          skillDone.delete(key);
          log(
            `${label} skill for ${name}: cannot install: ${error instanceof Error ? error.message : String(error)}; will retry at the next instance change`,
          );
        }
      });
    }
  }

  async function reconcile(): Promise<void> {
    const list = await options.instances.list();
    scheduleSkills(list);
    owners.clear();
    const wanted = new Map<string, { instance: Instance; allow: { ssh: boolean; sudo: boolean } }>();

    for (const instance of list) {
      const owner = await ownerOf(instance);
      if (owner) owners.set(instance.id, owner);
      const allow = { ssh: instance.settings?.sshRequests === true, sudo: instance.settings?.sudoRequests === true };
      if (allow.ssh || allow.sudo) wanted.set(instance.id, { instance, allow });
    }

    for (const [id, current] of controls) {
      const next = wanted.get(id)?.allow ?? { ssh: false, sudo: false };
      if (next.ssh === current.allow.ssh && next.sudo === current.allow.sudo) continue;
      controls.delete(id);
      const sudoOff = current.allow.sudo && !next.sudo;

      // The waiting sudo requests end first, so that their sessions read the reason before the socket closes. The stop
      // lets those answers go out.
      if (sudoOff) sudoBroker.endInstance(id, SUDO_INSTANCE_OFF);

      try {
        await current.control.stop();
      } catch (error) {
        log(`ssh control of ${id}: cannot stop: ${error instanceof Error ? error.message : String(error)}`);
      }

      // The instance opted out of a kind or was deleted: the hub ends what it holds for that kind. A kind that stays on
      // gets a new socket below.
      if (current.allow.ssh && !next.ssh) events.emit({ type: "ssh.instance-off", instanceId: id });
      if (sudoOff) events.emit({ type: "sudo.instance-off", instanceId: id });
    }

    for (const [id, { allow }] of wanted) {
      if (controls.has(id)) continue;
      const owner = owners.get(id);
      let control: LinuxSshControl | undefined;

      try {
        // The top folder belongs to the node: an instance user can enter it but cannot list it.
        await mkdir(dir, { recursive: true });
        await chmod(dir, 0o711);
        control = new LinuxSshControl({
          dir,
          instanceId: id,
          allow,
          ...(owner ?? {}),
          ...(options.chown ? { chown: options.chown } : {}),
          targets: () => broker.targets(),
          request: (input) => broker.request(input),
          sudo: (input, onLink, signal) => sudoBroker.request(input, onLink, signal),
        });
        await control.start();
        controls.set(id, { control, allow });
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
  const { sync, settled } = serialSync(reconcile, log);

  // A change that works updates the control sockets before the answer goes out.
  const instances = withSync(options.instances, sync);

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
    sudo: { events, broker: sudoBroker },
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
      await settled();
      await sshdCheck;

      for (const [id, { control }] of controls) {
        controls.delete(id);
        await control.stop().catch(() => {});
      }
    },
  };
}
