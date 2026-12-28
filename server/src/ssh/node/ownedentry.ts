import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";

// The state of a file or folder in the home of the account, before the node changes it.

/** Reads the entry and never follows a link. Undefined when nothing is there. */
export async function entryAt(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The entry, when it is a real file or folder. Undefined when nothing is there. A link and another kind are errors. */
export async function realEntry(path: string, kind: "file" | "folder"): Promise<Stats | undefined> {
  const stats = await entryAt(path);
  if (!stats) return undefined;
  if (stats.isSymbolicLink()) throw new Error(`${path} is a link`);
  if (kind === "file" ? !stats.isFile() : !stats.isDirectory()) throw new Error(`${path} is not a ${kind}`);
  return stats;
}
