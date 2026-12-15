// The parts of a Windows machine: processes, the service token, the registry, icacls and the SSH pipes. Only the entry
// point and the driver use them.
import { readFileSync } from "node:fs";
import { bunRunner, run, runAsync } from "../../shared/runner";
import { GrantAgent, SSH_SKILL, createMaintenanceSsh, ensureSkill, runScript } from "../../ssh";
import type { GrantAgentFactory, NodeSshOptions, SkillUser } from "../../ssh";
import { SUDO_SKILL_DIR, sudoSkill } from "../../sudo";
import { windowsClientLookup } from "./clients";
import { readCommandLine } from "./commandline";
import { definitionStatus } from "./definition";
import type { WindowsMachine } from "./machine";
import { processSnapshot } from "./memory";
import { ownerSid } from "./owner";
import { currentUserSid, sshPipes } from "./pipe";
import type { WinSshParts } from "./ssh";
import { checkSshClientHere } from "./sshclient";
import { runIcacls } from "./sshfiles";
import { restrictedSpawn, serviceAdminState } from "./token";
import { windowsTrust } from "./trust";
import { windowsUpdateEnv } from "./update";
import { filePresent, WIN_ELEVATE_CONFIG } from "./WinElevateSigners";
import { bunSpawn } from "./WinInstances";
import { WinProcessReader } from "./WinProcessReader";

/** The reader of the processes of this machine. */
export function windowsProcessReader(): WinProcessReader {
  return new WinProcessReader({ snapshot: processSnapshot, commandLine: readCommandLine, ownerSid });
}

/** The agent of a grant on a named pipe of this machine. The grant platform gives the pipe as its transport. */
export const pipeGrantAgent: GrantAgentFactory = (options) => new GrantAgent(options);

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
