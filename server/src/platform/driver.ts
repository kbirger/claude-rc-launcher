import type { DirOwner, Instances } from "../instances";
import type { BackgroundPlatform, ProcessReader } from "../sessions";
import type { IdentityFor } from "../shared/asuser";
import type { Runner } from "../shared/runner";
import type { NodeSshFactory, SshRunner } from "../ssh";
import type { ElevateSigners } from "../sudo";
import type { ClientVersionsLookup, DefinitionStatus, Updater, UpdateHooks } from "../updates";

// The parts of a node or a hub that differ by operating system. The entry point of each platform builds one
// (linuxDriver in platform/linux/, windowsDriver in platform/windows/) and gives it to startNode or startHub.
// The composition root imports this file only as types.

// `instances`, `clientVersions` and `backgroundPlatform` are factories. Each works one time, because a second backend
// would hold a second set of processes. The caller keeps the result.

export interface PlatformDriver<Backend extends Instances = Instances> {
  /** The instance backend: systemd units on Linux, managed processes on Windows. */
  instances: () => Backend;
  /** Builds the one updater of the process. startNode and startHub call it exactly once. */
  updater(hooks: UpdateHooks): Updater;
  clientVersions: () => ClientVersionsLookup;
  /** Missing: background sessions answer 501, for example on macOS. */
  backgroundPlatform?: () => BackgroundPlatform;
  ssh: NodeSshFactory;
  /** Reads the process trees of the running sessions. */
  processReader: () => ProcessReader;
  /** The owner of folders made through the UI. Missing or undefined: the service's own user. */
  dirOwner(): Promise<DirOwner | undefined>;
  /** Missing: the node cannot run commands as an instance user, so it has no cloner. */
  identityFor?: IdentityFor;
  /** Runs a command on this machine. The session routes and the background sessions use it. */
  run: Runner;
  /** Runs `ssh` on this machine for a maintenance grant of the hub. */
  maintenanceSsh: SshRunner;
  /** The signers of the elevate helper of this node (device-signed sudo). Missing: the node has no signers. */
  elevateSigners?: () => ElevateSigners;
  /** The state of the Windows service definition. Missing on Linux. */
  definition?(): DefinitionStatus | undefined;
}
