// The real parts of a Windows machine. Only the driver creates them, so a test cannot get them through a forgotten
// argument.
import { bunRunner } from "../../shared/runner";
import { SSH_SKILL, ensureSkill, runScript } from "../../ssh";
import type { NodeSshOptions, SkillUser } from "../../ssh";
import { readCommandLine } from "./commandline";
import { processSnapshot } from "./memory";
import { ownerSid } from "./owner";
import { currentUserSid, sshPipes } from "./pipe";
import type { WinSshParts } from "./ssh";
import { checkSshClientHere } from "./sshclient";
import { runIcacls } from "./sshfiles";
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
