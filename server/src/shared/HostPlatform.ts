import { lstatSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, readlink } from "node:fs/promises";
import path from "node:path";
import { PathRules } from "./PathRules";

/** The facts about an operating system that code outside this file may need. */
export interface HostFacts {
  /** The value that a node reports as `platform`. */
  readonly name: NodeJS.Platform;
  /** POSIX permission bits exist. False on win32: chmod and mode checks are skipped. */
  readonly fileModes: boolean;
  /** /proc exists. True on linux only. */
  readonly procfs: boolean;
  /** The real path of an open file descriptor, read from /proc/self/fd. Undefined without procfs. */
  readonly fdPath?: (fd: number) => Promise<string>;
  /** The machine-wide Claude Code settings file. Set on linux only. */
  readonly managedSettingsPath?: string;
  /** The public Ed25519 host key of sshd on this machine. */
  readonly sshHostKeyFile: string;
  /** Sessions can ask to run one command as root or SYSTEM (claude-rc sudo). True on linux and win32. */
  readonly sudoRequests: boolean;
}

const MANAGED_PATH_LINUX = "/etc/claude-code/managed-settings.json";

function factsOf(name: NodeJS.Platform): HostFacts {
  if (name === "win32") {
    return {
      name,
      fileModes: false,
      procfs: false,
      sshHostKeyFile: "C:\\ProgramData\\ssh\\ssh_host_ed25519_key.pub",
      sudoRequests: true,
    };
  }

  const sshHostKeyFile = "/etc/ssh/ssh_host_ed25519_key.pub";

  if (name === "linux") {
    return {
      name,
      fileModes: true,
      procfs: true,
      fdPath: (fd) => readlink(`/proc/self/fd/${fd}`),
      managedSettingsPath: MANAGED_PATH_LINUX,
      sshHostKeyFile,
      sudoRequests: true,
    };
  }

  return { name, fileModes: true, procfs: false, sshHostKeyFile, sudoRequests: false };
}

/** Why a user other than root can write a folder with these facts, or "" when only root can. */
function otherWriter(stats: { uid: number; mode: number }): string {
  if (stats.uid !== 0) return `owner uid ${stats.uid}`;
  if ((stats.mode & 0o002) !== 0) return "others can write";
  return (stats.mode & 0o020) !== 0 ? "group can write" : "";
}

/** The facts and the file system calls that differ by operating system. Use `of(name)` or `current()`. */
export class HostPlatform implements HostFacts {
  private static readonly cache = new Map<string, HostPlatform>();

  static of(name: NodeJS.Platform): HostPlatform {
    let host = HostPlatform.cache.get(name);

    if (host === undefined) {
      host = new HostPlatform(factsOf(name));
      HostPlatform.cache.set(name, host);
    }

    return host;
  }

  /** The platform of this process. The only read of `process.platform` in shared code. */
  static current(): HostPlatform {
    return HostPlatform.of(process.platform);
  }

  readonly name: NodeJS.Platform;
  readonly fileModes: boolean;
  readonly procfs: boolean;
  readonly fdPath?: (fd: number) => Promise<string>;
  readonly managedSettingsPath?: string;
  readonly sshHostKeyFile: string;
  readonly sudoRequests: boolean;
  readonly paths: PathRules;

  private constructor(facts: HostFacts) {
    this.name = facts.name;
    this.fileModes = facts.fileModes;
    this.procfs = facts.procfs;
    if (facts.fdPath !== undefined) this.fdPath = facts.fdPath;
    if (facts.managedSettingsPath !== undefined) this.managedSettingsPath = facts.managedSettingsPath;
    this.sshHostKeyFile = facts.sshHostKeyFile;
    this.sudoRequests = facts.sudoRequests;
    this.paths = PathRules.for(facts.name);
  }

  /** A copy with some facts replaced. For tests. */
  with(overrides: Partial<HostFacts>): HostPlatform {
    const facts: HostFacts = {
      name: this.name,
      fileModes: this.fileModes,
      procfs: this.procfs,
      sshHostKeyFile: this.sshHostKeyFile,
      sudoRequests: this.sudoRequests,
      ...(this.fdPath !== undefined ? { fdPath: this.fdPath } : {}),
      ...(this.managedSettingsPath !== undefined ? { managedSettingsPath: this.managedSettingsPath } : {}),
    };
    return new HostPlatform({ ...facts, ...overrides });
  }

  /** mkdir with mode 0o700, then chmod 0o700 if it made the folder and fileModes is true. */
  async makePrivateDir(dir: string): Promise<void> {
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created && this.fileModes) await chmod(dir, 0o700);
  }

  /** chmod if fileModes is true, else nothing. */
  async chmod(path: string, mode: number): Promise<void> {
    if (this.fileModes) await chmod(path, mode);
  }

  /** If fileModes is true and the mode has a group or other bit, throws. */
  assertOwnerOnly(file: string): void {
    if (this.fileModes && statSync(file).mode & 0o077) {
      throw new Error(`${file} must not be accessible by group or others (chmod 600)`);
    }
  }

  /**
   * Throws unless `dir` and every folder above it, up to /, are owned by root with no group or other write bit. This is
   * the rule of the helper (`PosixPathRule.check` in elevate/internal/platform/linuxhost/paths_linux.go). The sticky bit does not excuse a writable folder. It checks
   * the real path, so a link into a writable folder fails. The agent and the authentik setup both use it. Without file
   * modes (win32) there is nothing to check.
   */
  assertRootOnlyFolder(
    dir: string,
    lstat: (value: string) => { uid: number; mode: number } = lstatSync,
    realpath: (value: string) => string = realpathSync,
  ): void {
    if (!this.fileModes) return;

    for (let current = realpath(dir); ; current = path.dirname(current)) {
      const why = otherWriter(lstat(current));
      if (why !== "") throw new Error(`${current} can be written by a user other than root (${why})`);
      if (current === path.dirname(current)) return;
    }
  }
}
