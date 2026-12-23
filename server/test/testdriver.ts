import type { Config } from "../src/config/parse";
import { runAsPolicyFor } from "../src/instances";
import type { PlatformDriver } from "../src/platform/driver";
import { linuxDriver } from "../src/platform/linux";
import type { LinuxMachine } from "../src/platform/linux";
import { currentActor } from "../src/roles";
import { testLinuxMachine } from "./fakemachine";

export { noProcesses } from "./fakemachine";

/**
 * The Linux driver for a test, on the fake parts of `testLinuxMachine`: it runs no command, its SSH wiring is fake,
 * its updater refuses and its process reader reads nothing. `machine` replaces a part of the machine, and `overrides`
 * replaces a part of the driver. Building it reads no file and starts no process. A test with fake instances also
 * passes `identityFor: undefined`, so that its node or hub has no cloner, as a fake backend had before.
 */
export function testDriver(
  cfg: Config,
  overrides: Partial<PlatformDriver> = {},
  machine: Partial<LinuxMachine> = {},
): PlatformDriver {
  return { ...linuxDriver(cfg, testLinuxMachine(machine), runAsPolicyFor(cfg, currentActor)), ...overrides };
}
