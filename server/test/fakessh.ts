import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxNodeSsh } from "../src/platform/linux/LinuxNodeSsh";
import type { LinuxSshParts, LinuxSshWiring } from "../src/platform/linux/LinuxNodeSsh";
import { LinuxSshControl } from "../src/platform/linux/LinuxSshControl";
import type { UserDirectory } from "../src/shared/users";
import { GrantAgent, InstanceAgent, SSH_SKILL, UnixAgentTransport } from "../src/ssh";
import type { NodeSshOptions } from "../src/ssh";

const noUsers: UserDirectory = {
  list: () => Promise.resolve([]),
  get: () => Promise.resolve(undefined),
  lookup: () => Promise.resolve(undefined),
};

/** The fake parts of the machine. A part that the test gives in `options` wins. */
function fakeParts(options: NodeSshOptions): LinuxSshParts {
  return {
    // Only a name: the wiring makes the folder when it needs one, so a test that never uses it leaves nothing behind.
    dir: options.dir ?? join(tmpdir(), `fakessh-${randomUUID()}`),
    users: options.users ?? noUsers,
    isRoot: options.isRoot ?? (() => false),
    log: options.log ?? (() => {}),
    sshd: options.sshd,
    deploySkill: options.deploySkill ?? (() => Promise.resolve("unchanged" as const)),
    skillText: options.skillContent ?? (() => SSH_SKILL),
    runScript: () => Promise.reject(new Error("a test runs no provision script")),
    // The sockets of the agents and the controls go into `dir`, which is under the temp folder.
    createAgent: (agentOptions) => new GrantAgent(agentOptions),
    createControl: (controlOptions) => new LinuxSshControl(controlOptions),
    createInstanceAgent: ({ endpoint, ...agentOptions }) =>
      new InstanceAgent({ ...agentOptions, transport: new UnixAgentTransport(endpoint) }),
    // No account of a test is the one of the node. In user scope, that is not asked.
    ownUid: () => undefined,
    // The files belong into the real ~/.ssh, so a test that wants them gives files of a temporary folder.
    clientConfig: { apply: () => Promise.resolve(), remove: () => Promise.resolve() },
  };
}

/**
 * The SSH wiring of Linux on fake parts of the machine, for tests. Each part that the test does not give is a fake:
 * a folder name under the temp folder, no accounts, not root, no sshd, a deployer and an ssh config that write nothing.
 * `parts` replaces a fake.
 */
export function fakeLinuxSsh(options: NodeSshOptions, parts: Partial<LinuxSshParts> = {}): LinuxSshWiring {
  return new LinuxNodeSsh(options, { ...fakeParts(options), ...parts }).nodeSsh();
}
