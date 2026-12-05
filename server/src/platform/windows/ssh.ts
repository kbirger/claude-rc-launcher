import { HostPlatform } from "../../shared/HostPlatform";
import { defaultRunAs, runScript } from "../../ssh";
import type { AgentTransport, NodeSsh, NodeSshOptions, ScriptRunner, SshManagedRoutes } from "../../ssh";
import type { SshClientCheck } from "./sshclient";
import type { RunIcacls } from "./sshfiles";
import type { WinSshBridge } from "./WinSshBridge";
import { CLIENT_CACHE_MS, WinSshNode } from "./WinSshNode";

// The SSH parts of a Windows node. Only the Windows entry point (index.win.ts) reaches this file, so the Linux binaries
// do not contain it or the other files of platform/windows/.

export interface WindowsSshOptions extends NodeSshOptions {
  /** The top folder for SSH files. windowsDriver gives a folder in the data folder of the node. */
  dir: string;
  /** The link to the instances. The wiring fills it in. */
  bridge: WinSshBridge;
  /** The SSH client check. Default: the real check. */
  winClient?: () => Promise<SshClientCheck>;
  /** The SID of the service user. Default: read from `whoami`. */
  winSid?: () => string;
  /** Runs icacls. For tests. */
  winIcacls?: RunIcacls;
  /** The transport of the control pipe and of the agent pipe of a grant. For tests. */
  winTransports?: { control: () => AgentTransport; agent: (grantId: string) => AgentTransport };
  /** Whether the node may offer SSH requests at all. Default: true. */
  winEnabled?: boolean;
}

export { CLIENT_CACHE_MS };

/** The managed target routes of a Windows node. */
function managedRoutes(run: ScriptRunner): SshManagedRoutes {
  // The node is not root on Windows. So the sshd check answers `skipped`, and `defaultRunAs` without a user switch runs
  // a PowerShell script but refuses an `sh` script with 501.
  return {
    runAs: defaultRunAs(undefined, run),
    sshdReads: () => Promise.resolve("skipped"),
    hostKeyFile: HostPlatform.current().sshHostKeyFile,
  };
}

/**
 * The SSH wiring of a Windows node. The agent of a grant is a named pipe, the files have access lists, and the control
 * channel is one named pipe with a token for each instance (WinSshNode.ts). Every grant checks the client again.
 * With `winEnabled` false, the node has the managed target routes only, and SSH requests do not work.
 */
export function createWindowsSsh(options: WindowsSshOptions): NodeSsh {
  const sshManaged = managedRoutes(options.runScript ?? runScript);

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

  return new WinSshNode(options, sshManaged).nodeSsh();
}
