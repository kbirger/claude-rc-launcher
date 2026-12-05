import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxNodeSsh } from "../src/platform/linux/LinuxNodeSsh";
import type { LinuxSshParts, LinuxSshWiring } from "../src/platform/linux/LinuxNodeSsh";
import type { UserDirectory } from "../src/shared/users";
import { SSH_SKILL } from "../src/ssh";
import type { NodeSshOptions } from "../src/ssh";

const noUsers: UserDirectory = {
  list: () => Promise.resolve([]),
  get: () => Promise.resolve(undefined),
  lookup: () => Promise.resolve(undefined),
};

/** The fake parts of the machine. A part that the test gives in `options` wins. */
function fakeParts(options: NodeSshOptions): LinuxSshParts {
  return {
    dir: options.dir ?? mkdtempSync(join(tmpdir(), "fakessh-")),
    users: options.users ?? noUsers,
    isRoot: options.isRoot ?? (() => false),
    log: options.log ?? (() => {}),
    sshd: options.sshd,
    deploySkill: options.deploySkill ?? (() => Promise.resolve("unchanged" as const)),
    skillText: options.skillContent ?? (() => SSH_SKILL),
    runScript: () => Promise.reject(new Error("a test runs no provision script")),
  };
}

/**
 * The SSH wiring of Linux on fake parts of the machine, for tests. Each part that the test does not give is a fake:
 * a temporary folder, no accounts, not root, no sshd and a deployer that writes nothing.
 */
export function fakeLinuxSsh(options: NodeSshOptions): LinuxSshWiring {
  return new LinuxNodeSsh(options, fakeParts(options)).nodeSsh();
}
