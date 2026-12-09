import { constants, existsSync } from "node:fs";
import { access, chmod, lstat, mkdir, open, readdir, rename, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { removeEntry, runCommand } from "../../ssh";
import type { CommandResult } from "../../ssh";
import type { ElevateMachine, ElevateRead, ElevateStat } from "../../sudo";
import { codeOf, findTool, readBytes, refuseLinkAt, requireRealFolder, unlessMissing, writeTemp } from "./rootfiles";

// The real machine of the sudo node files. Every file goes to a new temporary file in its own folder first, gets its
// mode and owner root, and is renamed into place, so the helper never reads a half-written file and sudo never reads a
// half-written sudoers file. A link at a path or a folder that is a link is refused.

const VISUDO_FALLBACK = "/usr/sbin/visudo";
const SUDO_FALLBACK = "/usr/bin/sudo";
const COMMAND_TIMEOUT_MS = 30_000;

export interface LinuxElevateMachineOptions {
  /** Runs one command. A platform wiring gives `spawnElevateTool`. */
  run: (cmd: string[]) => Promise<CommandResult>;
  isRoot?: () => boolean;
  /** The path of the visudo binary. `undefined`: no visudo. */
  findVisudo?: () => string | undefined;
  /** The path of the sudo binary. `undefined`: no sudo. */
  findSudo?: () => string | undefined;
}

/** The real runner. Only a platform wiring gives it: a command changes the machine. */
export function spawnElevateTool(cmd: string[]): Promise<CommandResult> {
  return runCommand(cmd, COMMAND_TIMEOUT_MS);
}

/** The node files of a Linux machine. */
export class LinuxElevateMachine implements ElevateMachine {
  private readonly run: (cmd: string[]) => Promise<CommandResult>;
  private readonly root: () => boolean;
  private readonly findVisudo: () => string | undefined;
  private readonly findSudo: () => string | undefined;

  constructor(options: LinuxElevateMachineOptions) {
    this.findVisudo = options.findVisudo ?? (() => findTool("visudo", VISUDO_FALLBACK));
    this.findSudo = options.findSudo ?? (() => findTool("sudo", SUDO_FALLBACK));
    this.run = options.run;
    this.root = options.isRoot ?? (() => process.getuid?.() === 0);
  }

  isRoot(): boolean {
    return this.root();
  }

  hostname(): string {
    return hostname();
  }

  arch(): string {
    return process.arch;
  }

  fetch(url: string, init?: RequestInit): Promise<Response> {
    return fetch(url, init);
  }

  readFile(path: string): Promise<Uint8Array | undefined> {
    return readBytes(path);
  }

  /** The temporary name is `<path>.tmp-<pid>`. It holds a dot, so sudo ignores it in /etc/sudoers.d. */
  async writeTemp(path: string, data: Uint8Array | string, mode: number): Promise<string> {
    const folder = dirname(path);
    await mkdir(folder, { recursive: true, mode: 0o755 });
    // mkdir does not complain about a link to a folder, so the check comes after it.
    await requireRealFolder(folder);
    return await writeTemp({ path, data, mode, root: this.root() });
  }

  async ensureDir(path: string, mode: number): Promise<void> {
    await mkdir(path, { recursive: true, mode });
    await requireRealFolder(path);
    await chmod(path, mode);

    // The owner is changed through a handle on the folder, so a link swapped in cannot redirect it.
    if (this.root()) {
      const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

      try {
        await handle.chown(0, 0);
      } finally {
        await handle.close();
      }
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await refuseLinkAt(to);
    await rename(from, to);
  }

  async removeFile(path: string): Promise<void> {
    await requireRealFolder(dirname(path));
    await removeEntry(path);
  }

  /** O_NONBLOCK, so that a FIFO at the path cannot block the open. The stat is the one of the open file. */
  async readNoFollow(path: string): Promise<ElevateRead> {
    let handle: FileHandle;

    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return { kind: "missing" };
      if (codeOf(error) === "ELOOP") return { kind: "link" };
      throw error;
    }

    try {
      const info = await handle.stat();
      const kind = info.isFile() ? "file" : info.isDirectory() ? "dir" : "other";
      const stat = { kind, mode: info.mode & 0o777, uid: info.uid } as const;
      return { kind: "ok", data: kind === "file" ? new Uint8Array(await handle.readFile()) : new Uint8Array(), stat };
    } finally {
      await handle.close();
    }
  }

  async stat(path: string): Promise<ElevateStat | undefined> {
    const info = await unlessMissing(() => lstat(path));
    if (!info) return undefined;
    const kind = info.isFile() ? "file" : info.isDirectory() ? "dir" : info.isSymbolicLink() ? "link" : "other";
    return { kind, mode: info.mode & 0o777, uid: info.uid };
  }

  async visudo(file?: string): Promise<CommandResult> {
    const visudo = this.findVisudo();
    if (!visudo) return { code: 127, stdout: "", stderr: "visudo is not installed" };
    return this.run(file === undefined ? [visudo, "-c"] : [visudo, "-cf", file]);
  }

  hasVisudo(): boolean {
    return this.findVisudo() !== undefined;
  }

  async sudoVersion(): Promise<string | undefined> {
    const sudo = this.findSudo();
    if (!sudo) return undefined;
    const result = await this.run([sudo, "-V"]);
    return result.code === 0 ? result.stdout : undefined;
  }

  async isSocket(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isSocket();
    } catch {
      return false;
    }
  }

  /** access(W_OK) as root fails on a read-only mount (EROFS), so it finds a read-only system. */
  async writable(path: string): Promise<boolean> {
    let folder = path;

    while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder);

    try {
      await access(folder, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  listDir(path: string): Promise<string[] | undefined> {
    return unlessMissing(() => readdir(path));
  }
}
