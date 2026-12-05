import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import type { IdentityFor } from "../../shared/asuser";
import { HostPlatform } from "../../shared/HostPlatform";
import { HttpError } from "../../shared/HttpError";
import { bunRunner } from "../../shared/runner";
import type { UserDirectory } from "../../shared/users";
import {
  SSH_SKILL,
  SshBroker,
  SshdDropin,
  defaultRunAs,
  defaultSshdReads,
  ensureSkill,
  runScript,
  serialSync,
  withSync,
} from "../../ssh";
import type { NodeSsh, NodeSshOptions, SkillUser, SshNodeOptions } from "../../ssh";
import { SUDO_SKILL, SUDO_SKILL_DIR, SudoBroker } from "../../sudo";
import type { SudoNodeOptions } from "../../sudo";
import { switchedIdentity } from "./asuser";
import { LinuxGrantPlatform } from "./LinuxGrantPlatform";
import { LinuxSshControls } from "./LinuxSshControls";
import { LinuxSshdMachine, spawnSshdTool } from "./LinuxSshdMachine";
import { SkillScheduler } from "./SkillScheduler";
import { SshdReadCheck } from "./SshdReadCheck";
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

/** Under test, a default that would reach the machine is refused. */
function refuseLiveDefaults(options: NodeSshOptions): void {
  // `start` removes grant files below the folder. A test that forgets the folder would reach the live one of the machine.
  if (process.env.NODE_ENV === "test" && options.dir === undefined)
    throw new Error("createLinuxSsh needs a dir under test: the default folder is the live one of the machine");
  // The default deployer writes into the home of a real user. A test that forgets to inject one would reach it.
  if (process.env.NODE_ENV === "test" && options.deploySkill === undefined && options.cfg.installSkill !== false)
    throw new Error("createLinuxSsh needs a deploySkill under test: the default writes into a real home");
}

/** The options of the wiring with their defaults. */
function withDefaults(options: NodeSshOptions) {
  refuseLiveDefaults(options);

  return {
    dir: options.dir ?? SSH_RUN_DIR,
    users: options.users ?? passwdDirectory(),
    isRoot: options.isRoot ?? (() => process.getuid?.() === 0),
    log:
      options.log ??
      ((line: string) => {
        console.error(line);
      }),
    sshd:
      options.sshd ??
      (process.env.NODE_ENV === "test" ? undefined : new SshdDropin(new LinuxSshdMachine({ run: spawnSshdTool }))),
  };
}

/** The deployer of the skills that a node uses when nobody gives one. The sudo skill has its own folder. */
function realSkillDeployer(log: (line: string) => void, skillText: () => string) {
  return (user: SkillUser, dir?: string) =>
    ensureSkill(
      user,
      dir === SUDO_SKILL_DIR
        ? { run: bunRunner, log, content: SUDO_SKILL, dir }
        : { run: bunRunner, log, content: skillText() },
    );
}

/** The SSH wiring of a Linux node. SSH requests always work there, so `sshUsable` always resolves true. */
export function createLinuxSsh(options: NodeSshOptions): LinuxNodeSsh {
  const { dir, users, isRoot, log, sshd } = withDefaults(options);
  const { cfg, events } = options;
  const chown = options.chown ? { chown: options.chown } : {};
  const identityOf = accountIdentity(cfg, users, isRoot, () => process.getuid?.());
  const skillText = options.skillContent ?? (() => SSH_SKILL);
  const broker = new SshBroker({ events });
  const sudoBroker = new SudoBroker({ events });
  const deploySkill = options.deploySkill ?? realSkillDeployer(log, skillText);
  const skills = new SkillScheduler({ cfg, log, identityOf, deploySkill, skillText });
  const controls = new LinuxSshControls({ cfg, users, dir, events, broker, sudoBroker, log, ...chown });
  const sshdCheck = new SshdReadCheck(sshd, isRoot, log);
  /** The sshd check of the start. It runs in the background: a slow `sshd -T` must not delay the listener. */
  let checking: Promise<void> = Promise.resolve();

  /** One reconcile at a time. It never throws: a failure is one log line. */
  const { sync, settled } = serialSync(async () => {
    const list = await options.instances.list();
    skills.schedule(list);
    await controls.reconcile(list);
  }, log);

  return {
    ssh: {
      dir,
      events,
      broker,
      ...chown,
      grantPlatform: new LinuxGrantPlatform({ dir, resolveUser: (id) => controls.owners.get(id), ...chown }),
    },
    sudo: { events, broker: sudoBroker },
    // The managed routes have no defaults, so the wiring gives what a Linux node used: the user switch of the
    // instances, the sshd check of the drop-in and the host key of sshd.
    sshManaged: {
      runAs: defaultRunAs(identityOf, options.runScript ?? runScript),
      sshdReads: defaultSshdReads(identityOf, isRoot, sshd),
      hostKeyFile: HostPlatform.current().sshHostKeyFile,
    },
    sshUsable: () => Promise.resolve(true),
    // A change that works updates the control sockets before the answer goes out.
    instances: withSync(options.instances, sync),
    skillsSettled: () => skills.settled(),
    sshdSettled: () => checking,
    async start() {
      // The default user gets the skill also when the list of instances fails.
      skills.schedule([]);

      try {
        await removeGrantFiles(dir);
      } catch (error) {
        log(`ssh: cannot remove old grant files: ${error instanceof Error ? error.message : String(error)}`);
      }

      await sync();
      // The check never throws, so nobody needs to wait for it.
      checking = sshdCheck.run();
    },
    async stop() {
      await settled();
      await checking;
      await controls.stopAll();
    },
  };
}
