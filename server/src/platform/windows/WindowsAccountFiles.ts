import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { entryAt, realEntry, removeQuietly } from "../../ssh";
import type { AccountFiles } from "../../ssh";
import type { Replacement } from "./replacefile";
import { ensurePrivateFolder, writeGrantFile } from "./sshfiles";
import type { RunIcacls } from "./sshfiles";

export interface WindowsAccountFilesOptions {
  /** The SID of the service user, read at each use. */
  sid: () => string;
  icacls: RunIcacls;
  /** Puts a file in place of another one that keeps its access list. wiring.ts gives `replaceKeepingAccess`. */
  swap: (files: Replacement) => Promise<void>;
}

/**
 * The `.ssh` files of the account on Windows. An entry shows no owner and no access list here, and `ssh.exe` checks both
 * for each file that an `Include` names. The files of the node get the access list of its own folder.
 */
export class WindowsAccountFiles implements AccountFiles {
  readonly showsAccess = false;

  constructor(private readonly options: WindowsAccountFilesOptions) {}

  /** `ssh.exe` reads a backslash in a config as an escape. */
  configPath(path: string): string {
    return path.replaceAll("\\", "/");
  }

  own(path: string, kind: "file" | "folder"): Promise<Stats | undefined> {
    return realEntry(path, kind);
  }

  othersCanWrite(): boolean {
    return false;
  }

  strangersCanWrite(): boolean {
    return false;
  }

  async makePrivate(folder: string): Promise<void> {
    await realEntry(folder, "folder");
    await ensurePrivateFolder(folder, this.options.sid(), this.options.icacls);
  }

  create(path: string, text: string | Uint8Array): Promise<void> {
    return writeGrantFile(path, text);
  }

  /**
   * The config of the owner keeps its access entries and gets those of the private folder of the node, which are SYSTEM,
   * Administrators and this account. A new config has only the entries of that folder.
   */
  async replace(staged: string, path: string): Promise<void> {
    await ((await entryAt(path)) ? this.swapSafely(staged, path) : rename(staged, path));
  }

  /**
   * A swap that fails half way can leave the only copy of the owner's file at the backup name, so the file goes back from
   * there. Nothing else deletes a file with that name, so it is still there when that fails too.
   */
  private async swapSafely(staged: string, path: string): Promise<void> {
    const backup = join(dirname(staged), `old-${basename(path)}-${randomUUID()}`);

    try {
      await this.options.swap({ staged, path, backup });
    } catch (error) {
      await this.putBack(backup, path);
      throw error;
    }

    await removeQuietly(backup);
  }

  private async putBack(backup: string, path: string): Promise<void> {
    if ((await entryAt(path)) || !(await entryAt(backup))) return;

    try {
      await rename(backup, path);
    } catch (error) {
      throw new Error(`${path} is missing now. Its content is in ${backup}: move it back by hand`, { cause: error });
    }
  }
}
