import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";

// The state of a file or folder in the home of the account, before the node changes it.

const WRITE_FOR_OTHERS = 0o022;
const WRITE_FOR_GROUP = 0o020;
const WRITE_FOR_ALL = 0o002;

/** Reads the entry and never follows a link. Undefined when nothing is there. */
export async function entryAt(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export const othersCanWrite = (stats: Stats): boolean => (stats.mode & WRITE_FOR_OTHERS) !== 0;

/**
 * As `othersCanWrite`, but the main group of this account may write. On Debian and Ubuntu, each account has a group of
 * its own and new files get mode 664, and `ssh` takes such a config file.
 */
export const strangersCanWrite = (stats: Stats): boolean =>
  (stats.mode & WRITE_FOR_ALL) !== 0 || ((stats.mode & WRITE_FOR_GROUP) !== 0 && stats.gid !== process.getgid?.());

/** The entry, when it is a real file or folder of this account. Undefined when nothing is there, else an error. */
export async function ownEntry(path: string, kind: "file" | "folder"): Promise<Stats | undefined> {
  const stats = await entryAt(path);
  if (!stats) return undefined;
  if (stats.isSymbolicLink()) throw new Error(`${path} is a link`);
  if (kind === "file" ? !stats.isFile() : !stats.isDirectory()) throw new Error(`${path} is not a ${kind}`);
  if (stats.uid !== process.getuid?.()) throw new Error(`${path} belongs to another account`);
  return stats;
}
