import type { Stats } from "node:fs";

/**
 * The work on files in the `.ssh` folder of the account that differs by platform: who owns an entry, who can write to
 * it, and how a file changes without a moment where it is half written. `ssh` refuses a config that others can write, and
 * that stops every `ssh` of the account.
 */
export interface AccountFiles {
  /** The path as it stands in an ssh config. */
  configPath(path: string): string;
  /** The entry, when it is a real file or folder of this account and no link. Undefined when nothing is there, else an error. */
  own(path: string, kind: "file" | "folder"): Promise<Stats | undefined>;
  /** Whether an entry says who can write to it. If not, the two questions below always answer false. */
  readonly showsAccess: boolean;
  /** Whether others can write to the entry. */
  othersCanWrite(stats: Stats): boolean;
  /** As `othersCanWrite`, for a file of the owner that `ssh` takes also when a group of this account alone can write. */
  strangersCanWrite(stats: Stats): boolean;
  /** Makes a folder of the node, when it is missing, that only this account can use. An entry of another kind is an error. */
  makePrivate(folder: string): Promise<void>;
  /** Makes a new file that must not exist. `like` gives its owner and mode, where the platform has them. */
  create(path: string, text: string | Uint8Array, like?: Stats): Promise<void>;
  /** Puts `staged` in place of a file of the owner, in one step. The file keeps who can use it. */
  replace(staged: string, path: string): Promise<void>;
}
