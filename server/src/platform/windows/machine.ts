import type { TrustStore } from "../../instances";
import type { ProcessReader } from "../../sessions";
import type { Runner } from "../../shared/runner";
import type { NodeSshOptions, SshRunner } from "../../ssh";
import type { ClientLookup, ClientVersionIo, DefinitionStatus } from "../../updates";
import type { WinSshParts } from "./ssh";
import type { AdminState } from "./token";
import type { WinUpdateEnv } from "./update";
import type { WinDeps } from "./WinInstances";

/**
 * The parts of a Windows machine that `windowsDriver` builds on. `windowsMachine` in wiring.ts gives them, so that the
 * driver itself creates nothing that reaches the machine.
 */
export interface WindowsMachine {
  /** Whether the service account is an administrator. It reads the token of the process. */
  adminState: () => AdminState;
  /** Makes the spawn with a restricted copy of the service token, for an administrator service. */
  restrictedSpawn: () => WinDeps["spawn"];
  /** Runs `taskkill` and the other commands of the instances, and the commands of the session routes. */
  run: Runner;
  spawn: WinDeps["spawn"];
  snapshot: WinDeps["snapshot"];
  /** The trust lists of the service user. */
  trust: TrustStore;
  /** The commands that read the versions of the clients. */
  clientVersionIo: ClientVersionIo;
  /** Finds the clients of this machine, for the client versions. */
  clients: ClientLookup;
  updateEnv: (options: { dataDir: string; scheduleExit: () => void }) => WinUpdateEnv;
  sshParts: (options: NodeSshOptions) => WinSshParts;
  processReader: () => ProcessReader;
  /** The state of the service definition of the running binary. */
  definition: () => DefinitionStatus | undefined;
  /** Runs `ssh` for a maintenance grant. A Windows node runs no hub, but the driver has one part list. */
  maintenanceSsh: SshRunner;
  /** Whether the config of the elevate service is there. It reads the file system. */
  elevateConfigPresent: () => boolean;
}
