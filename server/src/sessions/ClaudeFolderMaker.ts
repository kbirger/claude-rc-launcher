import { constants } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rmdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { SettingsError } from "./errors";

/** What the folder step needs from the settings file options. The tests replace the root check and the handle lookups. */
export interface FolderOptions {
  ownerUid?: number;
  /** Tests: replace the root check, the chown and the handle-path lookup of the folder step. */
  isRoot?: () => boolean;
  chown?: (fh: FileHandle, uid: number, gid: number) => Promise<void>;
  verifyPath?: (fh: FileHandle) => Promise<string>;
  /** Tests: the host facts. Defaults to the host of this process. */
  host?: HostPlatform;
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

/** Removes `dir` only when it is still the folder that was made (same device and inode). rmdir never follows a symlink. */
async function removeIfStillMade(dir: string, made: BigIntStats | null): Promise<void> {
  const now = made ? await lstat(dir, { bigint: true }).catch(() => null) : null;
  if (made && now && now.isDirectory() && now.dev === made.dev && now.ino === made.ino)
    await rmdir(dir).catch(() => {});
}

/**
 * Makes the `.claude` folder of a new file, one level only. The parent must be a real folder (lstat: not a symlink) of the
 * instance user. The new folder is opened with O_DIRECTORY|O_NOFOLLOW and checked through the handle: a folder, made by
 * this process, at the expected place (through the host, /proc/self/fd on Linux). Only then does a root node chown it, through the handle,
 * so a path that the user swaps for a symlink in between is never followed. Anything wrong gives 403. Nothing that this
 * class did not create is removed or changed. A parent that is swapped after its check is a gap that we accept.
 */
export class ClaudeFolderMaker {
  constructor(private readonly opts: FolderOptions) {}

  private isRoot(): boolean {
    return (this.opts.isRoot ?? (() => process.getuid?.() === 0))();
  }

  async make(dir: string): Promise<void> {
    if (await exists(dir)) return; // the write checks an existing entry (a symlink is refused)
    const parent = await this.checkedParent(dir);

    try {
      await mkdir(dir, { mode: 0o700 });
    } catch {
      throw new SettingsError(403, "its folder cannot be made");
    }

    await this.checkMade(dir, parent);
  }

  /** The stat of the parent, once it is a real folder of the instance user. */
  private async checkedParent(dir: string): Promise<Stats> {
    const parent = await lstat(dirname(dir)).catch(() => null);
    if (!parent?.isDirectory()) throw new SettingsError(403, "its folder is not a real folder");
    // Fail closed: a root node that does not know the owner would leave a root-owned folder in the user's tree.
    if (this.isRoot() && this.opts.ownerUid === undefined)
      throw new SettingsError(403, "the owner of the folder is not known");
    if (this.opts.ownerUid !== undefined && parent.uid !== this.opts.ownerUid)
      throw new SettingsError(403, "its folder is owned by another user");
    return parent;
  }

  /**
   * Proves through a handle that the folder is the one that was just made, and gives it to the instance user. A failed
   * check removes the folder, and only if it is still the one that was made.
   */
  private async checkMade(dir: string, parent: Stats): Promise<void> {
    // What mkdir made, by device and inode.
    const made = await lstat(dir, { bigint: true }).catch(() => null);
    let fh: FileHandle | undefined;

    try {
      fh = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await this.checkHandle(fh, dir);
      await this.giveToOwner(fh, parent.gid);
    } catch {
      await removeIfStillMade(dir, made);
      throw new SettingsError(403, "its folder is not safe to use");
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  /** The path that the handle is at. */
  private whereIs(fh: FileHandle, fdPath: (fd: number) => Promise<string>): Promise<string> {
    return (this.opts.verifyPath ?? ((fileHandle: FileHandle) => fdPath(fileHandle.fd)))(fh);
  }

  /** The handle must be a folder of this process, and where the host can tell, at the expected place. */
  private async checkHandle(fh: FileHandle, dir: string): Promise<void> {
    const st = await fh.stat();
    if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error("not the folder that was made");
    const fdPath = (this.opts.host ?? HostPlatform.current()).fdPath;
    if (!fdPath) return;
    const expected = join(await realpath(dirname(dir)), basename(dir));
    if ((await this.whereIs(fh, fdPath)) !== expected) throw new Error("not at the expected place");
  }

  /** As root, the folder goes to the instance user, through the handle. */
  private async giveToOwner(fh: FileHandle, gid: number): Promise<void> {
    if (!this.isRoot() || this.opts.ownerUid === undefined) return;
    await (this.opts.chown ?? ((fileHandle, uid, group) => fileHandle.chown(uid, group)))(fh, this.opts.ownerUid, gid);
  }
}
