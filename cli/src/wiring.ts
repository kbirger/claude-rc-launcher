// The real parts of this machine for the claude-rc client, so that a test cannot get them through a forgotten argument.
// The server creates its own in server/src/platform/linux/wiring.ts.
import { LinuxSshdMachine, spawnSshdTool } from "../../server/src/platform/linux/LinuxSshdMachine";
import { SshdDropin } from "../../server/src/ssh";

/** The drop-in of the sshd of this machine. Its messages tell the owner to run `claude-rc node sshd`. */
export function realSshdDropin(): SshdDropin {
  return new SshdDropin(new LinuxSshdMachine({ run: spawnSshdTool }), { command: "claude-rc node sshd" });
}
