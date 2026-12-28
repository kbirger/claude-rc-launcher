import type { Stats } from "node:fs";
import { chmod, mkdir, rename } from "node:fs/promises";
import { realEntry, writeNewFile } from "../../ssh";
import type { AccountFiles } from "../../ssh";

const WRITE_FOR_OTHERS = 0o022;
const WRITE_FOR_GROUP = 0o020;
const WRITE_FOR_ALL = 0o002;

/** The `.ssh` files of the account on Linux: the owner and the mode of an entry say who can use it. */
export class LinuxAccountFiles implements AccountFiles {
  readonly showsAccess = true;

  configPath(path: string): string {
    return path;
  }

  async own(path: string, kind: "file" | "folder"): Promise<Stats | undefined> {
    const stats = await realEntry(path, kind);
    if (stats && stats.uid !== process.getuid?.()) throw new Error(`${path} belongs to another account`);
    return stats;
  }

  othersCanWrite(stats: Stats): boolean {
    return (stats.mode & WRITE_FOR_OTHERS) !== 0;
  }

  /**
   * The main group of this account may write. On Debian and Ubuntu, each account has a group of its own and new files get
   * mode 664, and `ssh` takes such a config file.
   */
  strangersCanWrite(stats: Stats): boolean {
    if ((stats.mode & WRITE_FOR_ALL) !== 0) return true;
    return (stats.mode & WRITE_FOR_GROUP) !== 0 && stats.gid !== process.getgid?.();
  }

  async makePrivate(folder: string): Promise<void> {
    const stats = await this.own(folder, "folder");
    if (!stats) await mkdir(folder, { mode: 0o700 });
    else if (this.othersCanWrite(stats)) throw new Error(`others can write to ${folder}`);
    await chmod(folder, 0o700);
  }

  async create(path: string, text: string | Uint8Array, like?: Stats): Promise<void> {
    await writeNewFile(path, text, like && { uid: like.uid, gid: like.gid });
    if (like) await chmod(path, like.mode & 0o777);
  }

  /** The new file has the owner and mode of the old one since `create`. */
  replace(staged: string, path: string): Promise<void> {
    return rename(staged, path);
  }
}
