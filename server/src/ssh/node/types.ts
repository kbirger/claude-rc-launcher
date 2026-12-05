import type { Config } from "../../config";
import type { NodeEvents } from "../../hosts";
import type { Instances } from "../../instances";
import type { UserDirectory } from "../../shared/users";
import type { SudoNodeOptions } from "../../sudo";
import type { ScriptRunner } from "./commands";
import type { GrantPlatform } from "./GrantPlatform";
import type { RunAs, SshdReads } from "./ManagedKeyInstaller";
import type { SkillResult, SkillUser } from "./skill";
import type { SshBroker } from "./SshBroker";
import type { SshdDropin } from "./SshdDropin";

// The options of the grant routes (`sshNodeApi`) and of the managed target routes (`sshManagedApi`). The node wiring
// builds them, so they sit with the node code and not in the route file.

export interface SshNodeOptions {
  /** The folder for the sockets and the files of the grants. The routes create it with mode 711. Each instance gets its own folder inside it with mode 700. */
  dir: string;
  events: NodeEvents;
  broker: SshBroker;
  /** The host keys of a server as `<type> <base64>` lines. */
  keyscan?: (address: string, port: number) => Promise<string[]>;
  probe?: (config: string, targetId: string) => Promise<{ code: number; stderr: string }>;
  signTimeoutMs?: number;
  /** Changes the owner of a path. For tests. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** The platform part of the grants. The wiring builds it. */
  grantPlatform: GrantPlatform;
}

export interface SshManagedOptions {
  /** The sshd host key file. The wirings give the Ed25519 key of sshd of `HostPlatform.current()`. */
  hostKeyFile?: string;
  /** Runs a provisioning script as the account. The wirings give `defaultRunAs`, which runs `sh -s` or PowerShell with the script on stdin. */
  runAs?: RunAs;
  /** Asks sshd whether it reads a key file. The Linux wiring gives `defaultSshdReads` with its drop-in. */
  sshdReads?: SshdReads;
}

/** The managed options with the parts that `sshManagedApi` needs. It has no defaults, so each wiring gives them. */
export type SshManagedRoutes = Required<Pick<SshManagedOptions, "runAs" | "sshdReads" | "hostKeyFile">> &
  SshManagedOptions;

export interface NodeSshOptions {
  cfg: Config;
  instances: Instances;
  events: NodeEvents;
  /** The top folder for SSH files. Default: `/run/claude-rc-ssh`. Tests give a temporary folder. */
  dir?: string;
  /** The accounts of the machine. Default: `/etc/passwd`. */
  users?: UserDirectory;
  /** Whether the node runs as root, so it can switch to another user. Default: the uid is 0. */
  isRoot?: () => boolean;
  /** Changes the owner of a path. For tests. */
  chown?: (path: string, uid: number, gid: number) => Promise<void>;
  /** One line for each failure. Default: `console.error`. */
  log?: (line: string) => void;
  /**
   * Puts the `ssh-access` skill into the home of a user. Default: `ensureSkill` with the real runner. Under test it has
   * no default, because the default writes into a real home. `skillContent` names its version, for tests.
   */
  deploySkill?: (user: SkillUser, dir?: string) => Promise<SkillResult>;
  /** The text of the skill. A change makes the node deploy it again. Default: the skill of the launcher. */
  skillContent?: () => string;
  /**
   * Linux only: the sshd drop-in, for the check at start and before a managed install. Default: the sshd of the
   * machine. Under test it has no default: the start does not check, and the managed routes refuse the check.
   */
  sshd?: SshdDropin;
  /** Linux only: runs a provisioning script. Default: the real runner. */
  runScript?: ScriptRunner;
}

export interface NodeSsh {
  /** The sudo routes. Missing on a node that cannot serve sudo requests (Windows): the routes are not mounted there. */
  sudo?: SudoNodeOptions;
  /** The grant routes. Missing on a Windows node that has SSH turned off: the routes answer 501 there. */
  ssh?: SshNodeOptions;
  /** Whether SSH requests work now. The settings help follows it. */
  sshUsable: () => Promise<boolean>;
  /** The managed target routes. Every node has them. */
  sshManaged: SshManagedRoutes;
  /** The instances of the node. A change to one of them updates the control sockets before the call returns. */
  instances: Instances;
  /** Removes the files that a grant left and opens the control sockets of the opted-in instances. */
  start(): Promise<void>;
  /** Closes the control sockets. */
  stop(): Promise<void>;
  /** Resolves when the skill deployments that are queued now are done. For tests and shutdown. */
  skillsSettled(): Promise<void>;
  /** Resolves when the sshd check of the start is done. The start does not wait for it. For tests and shutdown. */
  sshdSettled(): Promise<void>;
}

/** Builds the SSH parts of a node. The entry point picks one: `createLinuxSsh` on Linux, `createWindowsSsh` on Windows. */
export type NodeSshFactory = (options: NodeSshOptions) => NodeSsh;
