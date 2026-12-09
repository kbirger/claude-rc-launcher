// The real parts of a Linux machine for the server, so that a test cannot get them through a forgotten argument. The
// claude-rc client creates its own sshd drop-in, in cli/src/wiring.ts.
import type { Config } from "../../config";
import { HostPlatform } from "../../shared/HostPlatform";
import { bunRunner } from "../../shared/runner";
import { SSH_SKILL, SshdDropin, createMaintenanceSsh, ensureSkill, runScript } from "../../ssh";
import type { NodeSshFactory, NodeSshOptions, SkillUser } from "../../ssh";
import { ElevateInstaller, SUDO_SKILL, SUDO_SKILL_DIR } from "../../sudo";
import { LinuxElevateMachine, spawnElevateTool } from "./LinuxElevateMachine";
import { LinuxNodeSsh } from "./LinuxNodeSsh";
import type { LinuxSshParts } from "./LinuxNodeSsh";
import { LinuxProcessReader } from "./LinuxProcessReader";
import { LinuxSshdMachine, spawnSshdTool } from "./LinuxSshdMachine";
import type { LinuxMachine } from "./machine";
import { procMemoryReads } from "./memory";
import { fileTrust } from "./trust";
import { SSH_RUN_DIR } from "./unit";
import { realUpdateEnv } from "./updateenv";
import { passwdDirectory } from "./users";

/** The reader of the processes of this machine. */
export function realLinuxProcessReader(): LinuxProcessReader {
  return new LinuxProcessReader(procMemoryReads);
}

/** The drop-in of the sshd of this machine. `command` is what its messages tell the owner to run. */
export function realSshdDropin(command?: string): SshdDropin {
  return new SshdDropin(new LinuxSshdMachine({ run: spawnSshdTool }), command === undefined ? {} : { command });
}

/** The installer of the sudo helper on this machine. */
export function realElevateInstaller(): ElevateInstaller {
  return new ElevateInstaller(new LinuxElevateMachine({ run: spawnElevateTool }));
}

const runsAsRoot = (): boolean => process.getuid?.() === 0;

const errorLog = (line: string): void => {
  console.error(line);
};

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

/** The text of the ssh skill: the one that the caller gives, else the skill of the launcher. */
const skillTextOf = (options: NodeSshOptions) => options.skillContent ?? (() => SSH_SKILL);

/** The parts of this machine for the SSH wiring. A value in `options` wins. Creating them touches nothing. */
export function realLinuxSshParts(options: NodeSshOptions): LinuxSshParts {
  const log = options.log ?? errorLog;
  const skillText = skillTextOf(options);

  return {
    dir: options.dir ?? SSH_RUN_DIR,
    users: options.users ?? passwdDirectory(),
    isRoot: options.isRoot ?? runsAsRoot,
    log,
    sshd: options.sshd ?? realSshdDropin(),
    deploySkill: options.deploySkill ?? realSkillDeployer(log, skillText),
    skillText,
    runScript,
  };
}

/** The SSH wiring of a Linux node on the real machine. */
export const createLinuxSsh: NodeSshFactory = (options) =>
  new LinuxNodeSsh(options, realLinuxSshParts(options)).nodeSsh();

/** The parts of this machine for `linuxDriver`. Creating them reads no file and starts no process. */
export function realLinuxMachine(cfg: Config, host: HostPlatform = HostPlatform.current()): LinuxMachine {
  return {
    host,
    run: bunRunner,
    isRoot: runsAsRoot,
    users: passwdDirectory(),
    trust: fileTrust(),
    updateEnv: realUpdateEnv(cfg),
    ssh: createLinuxSsh,
    processReader: realLinuxProcessReader,
    maintenanceSsh: createMaintenanceSsh(),
  };
}
