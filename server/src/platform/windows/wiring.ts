// The real parts of a Windows machine. Only the driver creates them, so a test cannot get them through a forgotten
// argument.
import { readFileSync } from "node:fs";
import { bunRunner, run, runAsync } from "../../shared/runner";
import { SSH_SKILL, createMaintenanceSsh, ensureSkill, runScript } from "../../ssh";
import type { NodeSshOptions, SkillUser } from "../../ssh";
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
import { realWinUpdateEnv } from "./update";
import { bunSpawn } from "./WinInstances";
import { WinProcessReader } from "./WinProcessReader";

/** The reader of the processes of this machine. */
export function realWinProcessReader(): WinProcessReader {
  return new WinProcessReader({ snapshot: processSnapshot, commandLine: readCommandLine, ownerSid });
}

const errorLog = (line: string): void => {
  console.error(line);
};

/** The deployer of the skill when the caller gives none. */
function realSkillDeployer(options: NodeSshOptions, log: (line: string) => void) {
  const skillText = options.skillContent ?? (() => SSH_SKILL);
  return (user: SkillUser) => ensureSkill(user, { run: bunRunner, log, content: skillText() });
}

/** The parts of this machine for the SSH wiring. A value in `options` wins. Creating them touches nothing. */
export function realWindowsSshParts(options: NodeSshOptions): WinSshParts {
  const log = options.log ?? errorLog;

  return {
    checkClient: () => checkSshClientHere(),
    sid: currentUserSid,
    icacls: runIcacls,
    transports: sshPipes,
    deploySkill: options.deploySkill ?? realSkillDeployer(options, log),
    runScript,
    log,
  };
}

/** The parts of this machine for `windowsDriver`. Creating them reads no file and starts no process. */
export function realWindowsMachine(): WindowsMachine {
  return {
    adminState: serviceAdminState,
    restrictedSpawn,
    run: bunRunner,
    spawn: bunSpawn(),
    snapshot: processSnapshot,
    trust: windowsTrust(),
    clientVersionIo: { run, runAsync },
    clients: windowsClientLookup(),
    updateEnv: realWinUpdateEnv,
    sshParts: realWindowsSshParts,
    processReader: realWinProcessReader,
    definition: () => definitionStatus({ exePath: process.execPath, readFile: (path) => readFileSync(path, "utf8") }),
    maintenanceSsh: createMaintenanceSsh(),
  };
}
