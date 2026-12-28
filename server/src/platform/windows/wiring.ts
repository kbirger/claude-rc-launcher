// The parts of a Windows machine: processes, the service token, the registry, icacls and the SSH pipes. Only the entry
// point and the driver use them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../config";
import { bunRunner, run, runAsync } from "../../shared/runner";
import {
  AGENT_VARIABLE,
  ClientConfigFiles,
  GrantAgent,
  InstanceAgent,
  SSH_SKILL,
  checkConfig,
  createMaintenanceSsh,
  ensureSkill,
  runScript,
} from "../../ssh";
import type { ConfigCheck, GrantAgentFactory, InstanceAgentOptions, NodeSshOptions, SkillUser } from "../../ssh";
import { SUDO_SKILL_DIR, sudoSkill } from "../../sudo";
import { windowsClientLookup } from "./clients";
import { readCommandLine } from "./commandline";
import { definitionStatus } from "./definition";
import type { WindowsMachine } from "./machine";
import { processSnapshot } from "./memory";
import { ownerSid } from "./owner";
import { currentUserSid, sshPipes } from "./pipe";
import { replaceKeepingAccess } from "./replacefile";
import type { WinSshParts } from "./ssh";
import { checkSshClientHere, clientDirs } from "./sshclient";
import { runIcacls } from "./sshfiles";
import { restrictedSpawn, serviceAdminState } from "./token";
import { windowsTrust } from "./trust";
import { windowsUpdateEnv } from "./update";
import { WindowsAccountFiles } from "./WindowsAccountFiles";
import { filePresent, WIN_ELEVATE_CONFIG } from "./WinElevateSigners";
import { bunSpawn } from "./WinInstances";
import { WinProcessReader } from "./WinProcessReader";

/** The reader of the processes of this machine. */
export function windowsProcessReader(): WinProcessReader {
  return new WinProcessReader({ snapshot: processSnapshot, commandLine: readCommandLine, ownerSid });
}

/** The agent of a grant on a named pipe of this machine. The grant platform gives the pipe as its transport. */
export const pipeGrantAgent: GrantAgentFactory = (options) => new GrantAgent(options);

/** The SSH agent of an instance on a named pipe of this machine. */
export const pipeInstanceAgent = (options: InstanceAgentOptions): InstanceAgent => new InstanceAgent(options);

/**
 * The `exec` text of the ssh config: true only in a session, where the node sets the variable. `ssh.exe` runs it with
 * `cmd.exe`, also when `SHELL` names a bash.
 */
export const WIN_SESSION_TEST = `if not defined ${AGENT_VARIABLE} exit 1`;

/** The `ssh.exe` of this machine, from the folder that the client check takes too. */
const sshProgram = (): string | undefined =>
  clientDirs(process.env)
    .map((dir) => join(dir, "ssh.exe"))
    .find((path) => existsSync(path));

/** Asks the `ssh.exe` of this machine. Another `ssh` can come first on the PATH, for example that of Git. */
export const checkWindowsConfig: ConfigCheck = async (file, destination, agent) => {
  const ssh = sshProgram();
  if (!ssh) return { code: 127, stdout: "", stderr: "the Windows OpenSSH client is not installed" };
  const result = await checkConfig(file, destination, agent, ssh);
  return { ...result, stdout: result.stdout.replaceAll("\r\n", "\n") };
};

/** The ssh config of the targets, in the `.ssh` folder of the service user. */
export function windowsSshConfig(cfg: Config, log: (line: string) => void): ClientConfigFiles {
  return new ClientConfigFiles({
    sshFolder: join(cfg.serviceHome, ".ssh"),
    owner: cfg.node?.tls.stateDir ?? cfg.stateDir,
    sessionTest: WIN_SESSION_TEST,
    check: checkWindowsConfig,
    files: new WindowsAccountFiles({ sid: currentUserSid, icacls: runIcacls, swap: replaceKeepingAccess }),
    log,
  });
}

const errorLog = (line: string): void => {
  console.error(line);
};

/** The deployer of the skill when the caller gives none. */
function skillDeployer(options: NodeSshOptions, log: (line: string) => void) {
  const skillText = options.skillContent ?? (() => SSH_SKILL);
  return (user: SkillUser, dir?: string) =>
    dir === SUDO_SKILL_DIR
      ? ensureSkill(user, { run: bunRunner, log, content: sudoSkill("windows"), dir })
      : ensureSkill(user, { run: bunRunner, log, content: skillText() });
}

/** The parts of this machine for the SSH wiring. A value in `options` wins. Creating them touches nothing. */
export function windowsSshParts(options: NodeSshOptions): WinSshParts {
  const log = options.log ?? errorLog;

  return {
    checkClient: () => checkSshClientHere(),
    sid: currentUserSid,
    icacls: runIcacls,
    transports: sshPipes,
    deploySkill: options.deploySkill ?? skillDeployer(options, log),
    runScript,
    log,
    createAgent: pipeGrantAgent,
    createInstanceAgent: pipeInstanceAgent,
    clientConfig: windowsSshConfig(options.cfg, log),
  };
}

/** The parts of this machine for `windowsDriver`. Creating them reads no file and starts no process. */
export function windowsMachine(): WindowsMachine {
  return {
    adminState: serviceAdminState,
    restrictedSpawn,
    run: bunRunner,
    spawn: bunSpawn(),
    snapshot: processSnapshot,
    trust: windowsTrust(),
    clientVersionIo: { run, runAsync },
    clients: windowsClientLookup(),
    updateEnv: windowsUpdateEnv,
    sshParts: windowsSshParts,
    processReader: windowsProcessReader,
    definition: () => definitionStatus({ exePath: process.execPath, readFile: (path) => readFileSync(path, "utf8") }),
    maintenanceSsh: createMaintenanceSsh(),
    elevateConfigPresent: () => filePresent(WIN_ELEVATE_CONFIG),
  };
}
