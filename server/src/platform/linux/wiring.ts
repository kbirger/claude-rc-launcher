// The real parts of a Linux machine. Only this file and the driver create them, so a test cannot get them through a
// forgotten argument.
import { SshdDropin } from "../../ssh";
import { ElevateInstaller } from "../../sudo";
import { LinuxElevateMachine, spawnElevateTool } from "./LinuxElevateMachine";
import { LinuxSshdMachine, spawnSshdTool } from "./LinuxSshdMachine";

/** The drop-in of the sshd of this machine. `command` is what its messages tell the owner to run. */
export function realSshdDropin(command?: string): SshdDropin {
  return new SshdDropin(new LinuxSshdMachine({ run: spawnSshdTool }), command === undefined ? {} : { command });
}

/** The installer of the sudo helper on this machine. */
export function realElevateInstaller(): ElevateInstaller {
  return new ElevateInstaller(new LinuxElevateMachine({ run: spawnElevateTool }));
}
