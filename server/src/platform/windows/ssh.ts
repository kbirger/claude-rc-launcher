import { HostPlatform } from "../../shared/HostPlatform";
import { accountRunAs } from "../../ssh";
import type {
  AgentTransport,
  ClientConfigFiles,
  GrantAgentFactory,
  InstanceAgentOptions,
  NodeSsh,
  NodeSshOptions,
  ScriptRunner,
  SshManagedRoutes,
} from "../../ssh";
import type { SshClientCheck } from "./sshclient";
import type { RunIcacls } from "./sshfiles";
import type { InstancePipe, WinInstanceAgent } from "./WinInstanceAgents";
import type { WinSshBridge } from "./WinSshBridge";
import { CLIENT_CACHE_MS, WinSshNode } from "./WinSshNode";

// The SSH parts of a Windows node. Only the Windows entry point (index.win.ts) reaches this file, so the Linux binaries
// do not contain it or the other files of platform/windows/.

export interface WindowsSshOptions extends NodeSshOptions {
  /** The top folder for SSH files. windowsDriver gives a folder in the data folder of the node. */
  dir: string;
  /** The link to the instances. The wiring fills it in. */
  bridge: WinSshBridge;
  /** Whether the node may offer SSH requests at all. Default: true. */
  winEnabled?: boolean;
}

/** The parts of the machine that the SSH wiring touches. wiring.ts gives those of this machine. */
export interface WinSshParts {
  checkClient: () => Promise<SshClientCheck>;
  /** The SID of the service user. */
  sid: () => string;
  icacls: RunIcacls;
  /** The transport of the control pipe, of the agent pipe of a grant and of the agent pipe of an instance. */
  transports: (sid: () => string) => {
    control: () => AgentTransport;
    agent: (grantId: string) => AgentTransport;
    instance: () => InstancePipe;
  };
  deploySkill: NonNullable<NodeSshOptions["deploySkill"]>;
  runScript: ScriptRunner;
  /** One line for each failure. */
  log: (line: string) => void;
  /** Makes the agent of a grant, on the pipe that `transports` gives. */
  createAgent: GrantAgentFactory;
  /** Makes the SSH agent of an instance, on the pipe that `transports` gives. */
  createInstanceAgent: (options: InstanceAgentOptions) => WinInstanceAgent;
  /** The ssh config of the targets, in the `.ssh` folder of the service user. Neither call rejects. */
  clientConfig: Pick<ClientConfigFiles, "apply" | "remove">;
}

export { CLIENT_CACHE_MS };

/** The managed target routes of a Windows node. */
function managedRoutes(run: ScriptRunner): SshManagedRoutes {
  // The node is not root on Windows. So the sshd check answers `skipped`, and `accountRunAs` without a user switch runs
  // a PowerShell script but refuses an `sh` script with 501.
  return {
    runAs: accountRunAs(undefined, run),
    sshdReads: () => Promise.resolve("skipped"),
    hostKeyFile: HostPlatform.current().sshHostKeyFile,
  };
}

/**
 * The SSH wiring of a Windows node. The agent of a grant is a named pipe, the files have access lists, and the control
 * channel is one named pipe with a token for each instance (WinSshNode.ts). Every grant checks the client again.
 * With `winEnabled` false, the node has the managed target routes only, and SSH requests do not work.
 */
export function createWindowsSsh(options: WindowsSshOptions, parts: WinSshParts): NodeSsh {
  const sshManaged = managedRoutes(parts.runScript);

  if (options.winEnabled === false)
    return {
      sshManaged,
      sshUsable: () => Promise.resolve(false),
      instances: options.instances,
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      skillsSettled: () => Promise.resolve(),
      sshdSettled: () => Promise.resolve(),
    };

  return new WinSshNode(options, parts, sshManaged).nodeSsh();
}
