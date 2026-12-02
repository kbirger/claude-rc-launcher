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
  const owners = new Map<string, { uid: number; gid: number }>();
  const controls = new Map<string, LinuxSshControl>();
  let skillChain: Promise<void> = Promise.resolve();
  /** The sshd check of the start. It runs in the background: a slow `sshd -T` must not delay the listener. */
  let sshdCheck: Promise<void> = Promise.resolve();
  /** The refresh of the daemon units at the start. It runs in the background, like the sshd check. */
  let daemonRefresh: Promise<void> = Promise.resolve();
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
      let control: LinuxSshControl | undefined;

      try {
        // The top folder belongs to the node: an instance user can enter it but cannot list it.
        await mkdir(dir, { recursive: true });
        await chmod(dir, 0o711);
        control = new LinuxSshControl({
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

  /** Refreshes the daemon units of the instances, when they have them. It never throws: a failure is one log line. */
  async function refreshDaemonUnits(): Promise<void> {
    try {
      await options.instances.refreshDaemonUnits?.(log);
    } catch (error) {
      log(`daemon units: cannot refresh: ${error instanceof Error ? error.message : String(error)}`);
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
      // A node that wrote a daemon unit with an older text gets the text of today. A unit loops after an update of
      // Claude Code without it. Nothing restarts: systemd reads the new text at the next start of the unit.
      daemonRefresh = refreshDaemonUnits();
    },
    async stop() {
      await settled();
      await sshdCheck;
      await daemonRefresh;

      for (const [id, control] of controls) {
        controls.delete(id);
        await control.stop().catch(() => {});
      }
    },
  };
}
