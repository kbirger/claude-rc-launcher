import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinuxSsh } from "../src/platform/linux/ssh";
import type { UserDirectory } from "../src/shared/users";
import type { NodeSshFactory } from "../src/ssh";

const noUsers: UserDirectory = {
  list: () => Promise.resolve([]),
  get: () => Promise.resolve(undefined),
  lookup: () => Promise.resolve(undefined),
};

/**
 * The SSH wiring of Linux on fake parts of the machine, for tests. Each part that the test does not give is a fake:
 * a temporary folder, no accounts, not root and a deployer that writes nothing.
 */
export const fakeLinuxSsh: NodeSshFactory = (options) =>
  createLinuxSsh({
    ...options,
    dir: options.dir ?? mkdtempSync(join(tmpdir(), "fakessh-")),
    users: options.users ?? noUsers,
    isRoot: options.isRoot ?? (() => false),
    deploySkill: options.deploySkill ?? (() => Promise.resolve("unchanged" as const)),
    log: options.log ?? (() => {}),
    runScript: options.runScript ?? (() => Promise.reject(new Error("a test runs no provision script"))),
  });
