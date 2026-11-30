import type { Config } from "../src/config/parse";
import type { PlatformDriver } from "../src/platform/driver";
import { linuxDriver } from "../src/platform/linux";

/**
 * The Linux driver for a test, with the parts the test gives in place of the real ones. Building it reads no file and
 * starts no process, so a test that overrides `instances` still builds a real driver underneath. A test with fake
 * instances also passes `identityFor: undefined`, so that its node or hub has no cloner, as a fake backend had before.
 */
export function testDriver(cfg: Config, overrides: Partial<PlatformDriver> = {}): PlatformDriver {
  return { ...linuxDriver(cfg), ...overrides };
}
