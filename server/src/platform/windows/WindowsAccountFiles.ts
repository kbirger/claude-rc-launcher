import type { Stats } from "node:fs";
import { rename } from "node:fs/promises";
import { entryAt, realEntry } from "../../ssh";
import type { AccountFiles } from "../../ssh";
import { ensurePrivateFolder, writeGrantFile } from "./sshfiles";
import type { RunIcacls } from "./sshfiles";

export interface WindowsAccountFilesOptions {
  /** The SID of the service user, read at each use. */
  sid: () => string;
  icacls: RunIcacls;
  /** Puts a file in place of another one that keeps its access list. wiring.ts gives `replaceKeepingAccess`. */
  swap: (staged: string, path: string) => Promise<void>;
}

/**
 * The `.ssh` files of the account on Windows. An entry shows no owner and no access list here, and `ssh.exe` checks both
 * for each file that an `Include` names. The files of the node get the access list of its own folder.
 */
export class WindowsAccountFiles implements AccountFiles {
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

  /** The config of the owner keeps its own access list. A new one keeps that of the folder of the node. */
  async replace(staged: string, path: string): Promise<void> {
    await ((await entryAt(path)) ? this.options.swap(staged, path) : rename(staged, path));
  }
}
