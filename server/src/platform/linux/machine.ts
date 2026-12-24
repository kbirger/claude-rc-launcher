import type { TrustStore } from "../../instances";
import type { ProcessReader } from "../../sessions";
import type { HostPlatform } from "../../shared/HostPlatform";
import type { Runner } from "../../shared/runner";
import type { UserDirectory } from "../../shared/users";
import type { NodeSshFactory, SshRunner } from "../../ssh";
import type { UpdateEnv } from "./update";

/**
 * The parts of a Linux machine that `linuxDriver` builds on. `linuxMachine` in wiring.ts gives them, so that the driver
 * itself creates nothing that reaches the machine.
 */
export interface LinuxMachine {
  /** Decides the background sessions: a host without procfs, such as macOS, has none. */
  host: HostPlatform;
  /** Runs the commands of the instances and of the owner lookup: `systemctl`, `git` and `id`. */
  run: Runner;
  isRoot: () => boolean;
  /** The top folder of the SSH and sudo sockets, as `sshRunDir` gives it. The SSH wiring and the units use it. */
  sshDir: string;
  users: UserDirectory;
  /** The trust lists of the users, in their homes. */
  trust: TrustStore;
  /** The disk, network and commands of the updater and of the client versions. */
  updateEnv: UpdateEnv;
  ssh: NodeSshFactory;
  processReader: () => ProcessReader;
  /** Runs `ssh` for a maintenance grant of the hub. */
  maintenanceSsh: SshRunner;
}
