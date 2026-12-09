import { constants, existsSync } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { removeEntry, removeQuietly } from "../../ssh";

// The file steps of the Linux machines that write root files (LinuxElevateMachine, LinuxSshdMachine). A write never
// follows a link: a link at the path or a folder that is a link is refused, and the text goes to a new temporary file
// in the same folder first, so a reader never sees a half-written file.

const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

export const codeOf = (error: unknown): unknown => (error as NodeJS.ErrnoException | undefined)?.code;

/** The path of a tool on the PATH, or at `fallback` (`sudo` often runs with a PATH that has no `/usr/sbin`). */
export function findTool(name: string, fallback: string): string | undefined {
  return Bun.which(name) ?? (existsSync(fallback) ? fallback : undefined);
}

/** The value of `read`, or undefined when the path is missing. Any other error is thrown. */
export async function unlessMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
}

/** The bytes of a file, or undefined when it is missing. */
export function readBytes(path: string): Promise<Uint8Array | undefined> {
  return unlessMissing(async () => new Uint8Array(await readFile(path)));
}

/** Throws when the folder is a link or not a folder. A missing folder passes. */
export async function requireRealFolder(folder: string): Promise<void> {
  const info = await unlessMissing(() => lstat(folder));
  if (!info) return;
  if (info.isSymbolicLink()) throw new Error(`${folder} is a symbolic link. Nothing was changed.`);
  if (!info.isDirectory()) throw new Error(`${folder} is not a folder. Nothing was changed.`);
}

/** Throws when the path is a link. A missing path passes. */
export async function refuseLinkAt(path: string): Promise<void> {
  const info = await unlessMissing(() => lstat(path));
  if (info?.isSymbolicLink()) throw new Error(`${path} is a symbolic link. Nothing was changed.`);
}

/** What `writeTemp` writes, with which mode, and whether the owner becomes root. */
export interface TempWrite {
  path: string;
  data: Uint8Array | string;
  mode: number;
  root: boolean;
}

/**
 * Writes `<path>.tmp-<pid>` next to the path and returns its name. The folder must be checked by the caller. The mode
 * is set on the open file, so the umask does not matter and the file never has a wider mode. Owner root when `root`.
 * A failure after the open removes the temporary file.
 */
export async function writeTemp({ path, data, mode, root }: TempWrite): Promise<string> {
  await refuseLinkAt(path);
  const temp = `${path}.tmp-${process.pid}`;
  // A temporary file of a run that crashed. The folder is a real folder, so the unlink cannot leave it.
  await removeEntry(temp);
  const handle: FileHandle = await open(temp, NEW_FILE, 0o600);

  try {
    await handle.writeFile(data);
    await handle.chmod(mode);
    if (root) await handle.chown(0, 0);
    await handle.sync();
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await removeQuietly(temp);
    throw error;
  }

  return temp;
}
