// The parts of a Linux machine for the server: systemd, /proc, /etc/passwd, sshd and the ssh program. Only the entry
// point and the driver use them. The claude-rc client creates its own sshd drop-in, in cli/src/wiring.ts.
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Config } from "../../config";
import { HostPlatform } from "../../shared/HostPlatform";
import { bunRunner } from "../../shared/runner";
import {
  AGENT_VARIABLE,
  ClientConfigFiles,
  GrantAgent,
  InstanceAgent,
  SSH_SKILL,
  SshdDropin,
  UnixAgentTransport,
  checkConfig,
  createMaintenanceSsh,
  ensureSkill,
  runScript,
} from "../../ssh";
import type { GrantAgentFactory, NodeSshFactory, NodeSshOptions, SkillUser } from "../../ssh";
import { ElevateInstaller, SUDO_SKILL, SUDO_SKILL_DIR } from "../../sudo";
import type { ComponentResult } from "../../updates";
import { updateHelperFromRelease } from "./elevateupdate";
import { LinuxAccountFiles } from "./LinuxAccountFiles";
import { LinuxElevateMachine, spawnElevateTool } from "./LinuxElevateMachine";
import { LinuxNodeSsh } from "./LinuxNodeSsh";
import type { InstanceAgentFactory, LinuxSshParts } from "./LinuxNodeSsh";
import { LinuxProcessReader } from "./LinuxProcessReader";
import { LinuxSshControl } from "./LinuxSshControl";
import type { SshControlFactory } from "./LinuxSshControl";
import { LinuxSshdMachine, spawnSshdTool } from "./LinuxSshdMachine";
import type { LinuxMachine } from "./machine";
import { procMemoryReads } from "./memory";
import { fileTrust } from "./trust";
import { sshRunDir } from "./unit";
import { linuxUpdateEnv } from "./updateenv";
import { passwdDirectory } from "./users";

/** The reader of the processes of this machine. */
export function linuxProcessReader(): LinuxProcessReader {
  return new LinuxProcessReader(procMemoryReads);
}

/** The drop-in of the sshd of this machine. `command` is what its messages tell the owner to run. */
export function linuxSshdDropin(command?: string): SshdDropin {
  return new SshdDropin(new LinuxSshdMachine({ run: spawnSshdTool }), command === undefined ? {} : { command });
}

/** The agent of a grant on a Unix socket of this machine. */
export const unixGrantAgent: GrantAgentFactory = (options) => new GrantAgent(options);

/** The control socket of an instance, a Unix socket of this machine. */
export const unixSshControl: SshControlFactory = (options) => new LinuxSshControl(options);

/** The SSH agent of an instance, on a Unix socket of this machine. */
export const unixInstanceAgent: InstanceAgentFactory = ({ endpoint, ...options }) =>
  new InstanceAgent({ ...options, transport: new UnixAgentTransport(endpoint) });

/** The `exec` text of the ssh config: true only in a session, where the unit of the instance sets the variable. */
export const SESSION_TEST = `test x$${AGENT_VARIABLE} != x`;

/** The state folder of this node or hub. It names the owner of the ssh config, for two nodes on one account. */
export const stateFolder = (cfg: Config): string => cfg.node?.tls.stateDir ?? cfg.stateDir;

/** The ssh config of the targets, in the real `~/.ssh` of the account of this process. */
export function accountSshConfig(cfg: Config, log: (line: string) => void): ClientConfigFiles {
  return new ClientConfigFiles({
    sshFolder: join(userInfo().homedir, ".ssh"),
    owner: stateFolder(cfg),
    sessionTest: SESSION_TEST,
    check: checkConfig,
    files: new LinuxAccountFiles(),
    log,
  });
}

/** The installer of the sudo helper on this machine. */
export function linuxElevateInstaller(): ElevateInstaller {
  return new ElevateInstaller(new LinuxElevateMachine({ run: spawnElevateTool }));
}

const processUid = (): number | undefined => process.getuid?.();

const runsAsRoot = (): boolean => processUid() === 0;

/**
 * The helper update of `elevate update` on this machine: the helper of a release from GitHub, put in place as root.
 * It reads no config, so the update parts are those of a system-scope service of root.
 */
export function linuxHelperUpdate(): (release: string | undefined) => Promise<ComponentResult> {
  return (release) =>
    updateHelperFromRelease(linuxUpdateEnv({ serviceHome: "/root", scope: "system" }), {
      ...(release === undefined ? {} : { release }),
      isRoot: runsAsRoot,
      log: (line) => {
        console.log(line);
      },
    });
}

/** The SSH socket folder of this process: `/run/claude-rc-ssh`, or the runtime folder of the account in user scope. */
const processSshDir = (cfg: Config): string => sshRunDir(cfg, { env: process.env, uid: process.getuid?.() });

const errorLog = (line: string): void => {
  console.error(line);
};

/** The deployer of the skills that a node uses when nobody gives one. The sudo skill has its own folder. */
function skillDeployer(log: (line: string) => void, skillText: () => string) {
  return (user: SkillUser, dir?: string) =>
    ensureSkill(
      user,
      dir === SUDO_SKILL_DIR
        ? { run: bunRunner, log, content: SUDO_SKILL, dir }
        : { run: bunRunner, log, content: skillText() },
    );
}

/** The text of the ssh skill: the one that the caller gives, else the skill of the launcher. */
const skillTextOf = (options: NodeSshOptions) => options.skillContent ?? (() => SSH_SKILL);

/** The parts of this machine for the SSH wiring. A value in `options` wins. Creating them touches nothing. */
export function linuxSshParts(options: NodeSshOptions): LinuxSshParts {
  const log = options.log ?? errorLog;
  const skillText = skillTextOf(options);

  return {
    dir: options.dir ?? processSshDir(options.cfg),
    users: options.users ?? passwdDirectory(),
    isRoot: options.isRoot ?? runsAsRoot,
    log,
    sshd: options.sshd ?? linuxSshdDropin(),
    deploySkill: options.deploySkill ?? skillDeployer(log, skillText),
    skillText,
    runScript,
    createAgent: unixGrantAgent,
    createControl: unixSshControl,
    createInstanceAgent: unixInstanceAgent,
    ownUid: processUid,
    clientConfig: accountSshConfig(options.cfg, log),
  };
}

/** The SSH wiring of a Linux node on this machine. */
export const createLinuxSsh: NodeSshFactory = (options) => new LinuxNodeSsh(options, linuxSshParts(options)).nodeSsh();

/** The parts of this machine for `linuxDriver`. Creating them reads no file and starts no process. */
export function linuxMachine(cfg: Config, host: HostPlatform = HostPlatform.current()): LinuxMachine {
  return {
    host,
    run: bunRunner,
    isRoot: runsAsRoot,
    sshDir: processSshDir(cfg),
    users: passwdDirectory(),
    trust: fileTrust(),
    updateEnv: linuxUpdateEnv(cfg),
    ssh: createLinuxSsh,
    processReader: linuxProcessReader,
    maintenanceSsh: createMaintenanceSsh(),
  };
}
