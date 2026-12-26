import type { Identity } from "../shared/asuser";
import type { SystemUser } from "../shared/users";
import type { InstanceSettings, SettingsPatch } from "./settings";
import type { TrustCheck } from "./trustcover";
import type { Instance as ContractInstance } from "#contracts/instances";

/** An instance of this node: its settings, when present, have every field. */
export type Instance = Omit<ContractInstance, "settings"> & { settings?: InstanceSettings };
/** The answer of a settings change. `applied` is false when the change was only saved (a paused instance). */
export interface UpdateResult {
  instance: Instance;
  previous: InstanceSettings;
  applied: boolean;
}

export interface UsersInfo {
  selectable: boolean;
  default: string;
  users: { name: string }[];
}

/** A background session process, as its live file names it. The instance user writes that file, so both are claims. */
export interface BackgroundProcess {
  pid: number;
  procStart?: string;
}

/**
 * What the HTTP layer needs from an instance backend. The systemd one is `LinuxInstances`;
 * another platform supplies its own and passes it in at start-up.
 */
export interface Instances {
  list(): Promise<Instance[]>;
  /**
   * Bytes of memory by instance id. `background` holds the processes of the background sessions of each instance. An
   * instance that is paused or cannot be read has no entry. `list` reads no memory, because it is called often.
   */
  memory(background: Map<string, BackgroundProcess[]>): Promise<Map<string, number>>;
  start(input: {
    path: string;
    name?: string;
    user?: string;
    addTrust?: boolean;
    settings?: SettingsPatch;
  }): Promise<Instance>;
  stop(id: string): Promise<void>;
  /**
   * Restarts the instance with its current settings. Not every backend has it. `claude` refuses to start in a folder that
   * is not trusted, so such a restart throws 428 and stops nothing, or first trusts the folder when `addTrust` is set.
   */
  restart?(id: string, addTrust?: boolean): Promise<void>;
  /**
   * Changes the settings and restarts the instance. If the instance does not stay up, the old settings come back
   * and the call throws 409 with `code` and the old `settings`. A patch equal to the current settings does nothing.
   * `applied` is false when the instance is paused: the change is only saved, and nothing checks it before the resume.
   */
  update?(id: string, patch: SettingsPatch): Promise<UpdateResult>;
  /** Stops the service but keeps the instance, so `resume` can start it again. Not every backend has it. */
  pause?(id: string): Promise<void>;
  resume?(id: string): Promise<void>;
  logs(id: string, lines: number): Promise<string>;
  users(): Promise<UsersInfo>;
  trustFilter(user?: string): Promise<TrustCheck>;
  dirOwnerFor(user?: string): Promise<{ uid: number; gid: number } | undefined>;
  /** The instance folder and the home of the user it runs as: where its Claude transcripts live. */
  claudeHome?(id: string): Promise<{
    path: string;
    home: string;
    identity?: Identity;
    claudeBin?: string;
    user?: string;
    scope?: "system" | "user";
  }>;
  /** Makes sure that the persistent Claude Code daemon of the user runs. Linux only. */
  ensureDaemon?(user?: string): Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }>;
  /**
   * Rewrites each daemon unit file that exists and differs from the unit that `ensureDaemon` writes today. It creates,
   * starts and restarts no unit. It never throws: each failure is one line to `log`. Linux only.
   */
  refreshDaemonUnits?(log: (line: string) => void): Promise<void>;
  /**
   * Renders the unit of each instance with SSH requests on again, when the line of its SSH agent is missing or differs.
   * It restarts nothing: an instance gets the variable at its next restart. It never throws: each failure is one line
   * to `log`. Linux only.
   */
  refreshInstanceUnits?(log: (line: string) => void): Promise<void>;
  /** Trusts an absolute folder for the user of the instance. A no-op for a trusted folder. */
  trustInstanceFolder?(id: string, absPath: string): Promise<void>;
  /** Adds an absolute folder to the trust list of `user`. A no-op for a trusted folder. The cloner calls it. */
  trustFolder?(user: string | undefined, absPath: string): Promise<void>;
}

export type TrustOwner = Pick<SystemUser, "home"> & { uid?: number; gid?: number };

export interface TrustStore {
  checker(home: string): Promise<TrustCheck>;
  /**
   * uid/gid are the owner of the written file (new or replaced); undefined when the user is not in passwd
   * (the file is then not chowned). A `.claude.json` that is a symlink, a hard link or not a regular file is refused.
   */
  add(user: TrustOwner, absPath: string): Promise<void>;
}
