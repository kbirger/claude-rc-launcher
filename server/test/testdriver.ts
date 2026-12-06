import type { Config } from "../src/config/parse";
import type { PlatformDriver } from "../src/platform/driver";
import { linuxDriver } from "../src/platform/linux";
import type { ProcessReader } from "../src/sessions";
import { fakeLinuxSsh } from "./fakessh";

/** A test reads no processes of the host. */
export const noProcesses: ProcessReader = { read: () => Promise.resolve(new Map()) };

/**
 * The Linux driver for a test, with the parts the test gives in place of the real ones. Its SSH wiring is always on
 * fake parts of the machine, so that a test cannot reach the real one. Its process reader reads nothing, unless the
 * test gives one. Building it reads no file and
 * starts no process, so a test that overrides `instances` still builds a real driver underneath. A test with fake
 * instances also passes `identityFor: undefined`, so that its node or hub has no cloner, as a fake backend had before.
 */
export function testDriver(cfg: Config, overrides: Partial<PlatformDriver> = {}): PlatformDriver {
  return { ...linuxDriver(cfg), ssh: fakeLinuxSsh, processReader: () => noProcesses, ...overrides };
}
