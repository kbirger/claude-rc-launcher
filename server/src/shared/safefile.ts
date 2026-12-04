import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HostPlatform } from "./HostPlatform";

/** Larger than any real settings file. A bigger file is refused, not read. */
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * `hash` is the SHA-256 (hex) of the exact bytes that were read. A writer compares it with a fresh read to find out that
 * the file changed after the user loaded it.
 */
export type FileRead =
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  /** `realPath` is set only with `follow`: the file that was really read. */
  | { kind: "ok"; bytes: Buffer; mode: number; hash: string; mtimeMs: number; realPath?: string };

interface ReadOptions {
  expectedPath?: string;
  ownerUid?: number;
  follow?: boolean;
  host?: HostPlatform;
}

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const invalid = (reason: string): FileRead => ({ kind: "invalid", reason });

/** The real path of a file, or the read result when it cannot be resolved. */
async function followSymlinks(file: string): Promise<string | FileRead> {
  try {
    return await realpath(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return invalid("it cannot be resolved");
  }
}

/** Opens a file for reading, without following a symlink and without blocking. A failed open gives the read result. */
async function openForRead(target: string): Promise<FileHandle | FileRead> {
  try {
    return await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    return invalid(code === "ELOOP" ? "it is a symlink" : "it cannot be opened");
  }
}

/** Why the open handle is not at the place that the caller expects. Only a host that can name the path of a handle checks. */
async function placeProblem(
  fh: FileHandle,
  expectedPath: string | undefined,
  host?: HostPlatform,
): Promise<string | undefined> {
  const fdPath = (host ?? HostPlatform.current()).fdPath;
  if (expectedPath === undefined || !fdPath) return undefined;
  let opened: string;

  try {
    opened = await fdPath(fh.fd);
  } catch {
    return "it cannot be verified";
  }

  return opened === expectedPath ? undefined : "it is not at the expected place";
}

/** Why a file is not one that the caller may read: not a regular file, another owner, more than one link, too large. */
function statProblem(st: Stats, ownerUid: number | undefined): string | undefined {
  if (!st.isFile()) return "it is not a regular file";
  // A hard link could be another user's file. A copy written back would then belong to this user.
  if (ownerUid !== undefined && st.uid !== ownerUid) return "owned by another user";
  if (st.nlink !== 1) return "it has more than one link";
  if (st.size > MAX_FILE_BYTES) return "it is too large";
  return undefined;
}

/** The bytes of the file, or `undefined` when it is larger than the cap. */
async function readCapped(fh: FileHandle): Promise<Buffer | undefined> {
  // Read at most one byte over the cap, so a file that grows after the stat still cannot pass it.
  const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
  let count = 0;

  for (;;) {
    const { bytesRead } = await fh.read(buf, count, buf.length - count, count);
    if (bytesRead === 0) break;
    count += bytesRead;
    if (count === buf.length) return undefined;
  }

  return Buffer.from(buf.subarray(0, count));
}

/** Checks an open handle and reads it. */
async function readOpenFile(
  fh: FileHandle,
  target: string,
  expectedPath: string | undefined,
  options: ReadOptions,
): Promise<FileRead> {
  const misplaced = await placeProblem(fh, expectedPath, options.host);
  if (misplaced !== undefined) return invalid(misplaced);
  const st = await fh.stat();
  const refused = statProblem(st, options.ownerUid);
  if (refused !== undefined) return invalid(refused);
  const bytes = await readCapped(fh);
  if (!bytes) return invalid("it is too large");

  return {
    kind: "ok",
    bytes,
    mode: st.mode & 0o777,
    hash: sha256Hex(bytes),
    mtimeMs: st.mtimeMs,
    ...(options.follow ? { realPath: target } : {}),
  };
}

/**
 * Reads a file that the instance user controls, without following a symlink and without blocking on a FIFO or a device.
 * As root, such a file is in another user's home, so the user decides what is at this path. This function reads bytes only.
 * Each caller parses them.
 *
 * `expectedPath` is the real path (no symlink in it) that the caller worked out before the open. Where the host can name the path of an open handle
 * (Linux, through /proc/self/fd), the opened handle must really be at that path. This closes the gap between the caller's check of the folder and the open: a
 * folder that the user swaps for a symlink in that gap gives `invalid`. O_NOFOLLOW only covers the last name.
 *
 * `follow` reads through symlinks, in the file name or in a folder (a settings file kept in a dotfiles repo is a common
 * setup, and Claude Code reads it too). The path is resolved first, and then the real file is opened with O_NOFOLLOW and
 * checked to be at the resolved place. A symlink is a way for the user to name any file that this process can read, so
 * `ownerUid` (the instance user, when this process is not that user) must own the real file. The owner is read from the
 * open handle, not from the path.
 */
export async function readUserFile(file: string, options: ReadOptions = {}): Promise<FileRead> {
  let target = file;
  let expectedPath = options.expectedPath;

  if (options.follow) {
    const resolved = await followSymlinks(file);
    if (typeof resolved !== "string") return resolved;
    target = resolved;
    expectedPath = target;
  }

  const opened = await openForRead(target);
  if ("kind" in opened) return opened;

  try {
    return await readOpenFile(opened, target, expectedPath, options);
  } catch {
    return invalid("it cannot be read");
  } finally {
    await opened.close().catch(() => {});
  }
}

/** The file changed after the caller read it (or it exists when the caller saw none). Nothing was written. */
export class FileConflict extends Error {
  constructor() {
    super("the file changed since it was read");
    this.name = "FileConflict";
  }
}

/** The file or its folder is not safe to write. `reason` is for the user. Nothing was written. */
export class FileRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "FileRefused";
  }
}

export interface WriteOpts {
  ownerUid?: number;
  gid?: number;
  /** Default true: the file and its folder must belong to `ownerUid`. False: `ownerUid` and `gid` only set the new owner. */
  checkOwner?: boolean;
  /** Hash from `readUserFile` that the caller saw, or null for "missing". Omit to skip the check. */
  expectedHash?: string | null;
  follow?: boolean; // write the real file behind a symlink
  chown?: (fh: FileHandle, uid: number, gid: number) => Promise<void>; // tests
  isRoot?: () => boolean; // tests
}

// One write at a time per real path, so a hash check and the rename that follows it cannot interleave.
const queues = new Map<string, Promise<unknown>>();

function serial<Value>(key: string, job: () => Promise<Value>): Promise<Value> {
  const run = (queues.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

const processIsRoot = (): boolean => process.getuid?.() === 0;

/** The queue key: the real path of the file, or of its folder plus the name when the file does not exist yet. */
async function queueKey(file: string, follow: boolean | undefined): Promise<string> {
  const viaFolder = async () => join(await realpath(dirname(file)), basename(file));

  try {
    return follow ? await realpath(file) : await viaFolder();
  } catch {
    try {
      return await viaFolder();
    } catch {
      throw new FileRefused("its folder cannot be resolved");
    }
  }
}

/** With `expectedHash` the file must be as the caller saw it: the same bytes, or still missing for `null`. */
function checkExpectedHash(fileRead: FileRead, expectedHash: string | null | undefined): void {
  if (expectedHash === undefined) return;
  const seen = fileRead.kind === "ok" ? fileRead.hash : null;
  if (seen !== expectedHash) throw new FileConflict();
}

/** The folder must be a real folder, not a symlink, and of `checkUid` when there is one. */
async function requireRealFolder(dir: string, checkUid: number | undefined): Promise<void> {
  const dst = await lstat(dir).catch(() => null);
  if (!dst?.isDirectory()) throw new FileRefused("its folder is not a real folder");
  if (checkUid !== undefined && dst.uid !== checkUid) throw new FileRefused("its folder is owned by another user");
}

/** Sets the mode and the owner of the temp file through its handle, then writes the bytes. */
async function fillTemp(fh: FileHandle, mode: number, bytes: Buffer, writeOpts: WriteOpts): Promise<void> {
  const chown = writeOpts.chown ?? ((handle, uid, gid) => handle.chown(uid, gid));
  const isRoot = writeOpts.isRoot ?? processIsRoot;
  await fh.chmod(mode);
  if (isRoot() && writeOpts.ownerUid !== undefined && writeOpts.gid !== undefined)
    await chown(fh, writeOpts.ownerUid, writeOpts.gid);
  await fh.writeFile(bytes);
}

/**
 * Writes the bytes to a temp file next to `target`, then renames it over `target`. A failure removes the temp file.
 * The name is random and the open uses O_EXCL ("wx"), so it never follows a symlink that the user planted.
 * All permission and owner changes go through the open handle, never the path.
 */
async function writeViaTemp(target: string, bytes: Buffer, mode: number, writeOpts: WriteOpts): Promise<void> {
  const tmp = `${target}.${randomBytes(8).toString("hex")}.tmp`;

  try {
    const fh = await open(tmp, "wx", 0o600);

    try {
      await fillTemp(fh, mode, bytes, writeOpts);
    } finally {
      await fh.close();
    }

    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** The work of one write, inside the queue of its path. */
async function replaceFile(
  file: string,
  bytes: Buffer,
  key: string,
  writeOpts: WriteOpts,
): Promise<{ hash: string; realPath: string }> {
  const checkUid = writeOpts.checkOwner === false ? undefined : writeOpts.ownerUid;
  const fileRead = await readUserFile(file, { follow: writeOpts.follow, ownerUid: checkUid });
  if (fileRead.kind === "invalid") throw new FileRefused(fileRead.reason);
  checkExpectedHash(fileRead, writeOpts.expectedHash);
  const target = fileRead.kind === "ok" && fileRead.realPath !== undefined ? fileRead.realPath : key;
  await requireRealFolder(dirname(target), checkUid);
  await writeViaTemp(target, bytes, fileRead.kind === "ok" ? fileRead.mode : 0o600, writeOpts);
  return { hash: sha256Hex(bytes), realPath: target };
}

/**
 * Replaces a file that the instance user controls: the new bytes go to a temp file in the same folder, then a rename.
 * The result is the old file or the new one, never a broken one. The mode of an existing file is kept (new: 0600).
 * As root, the owner comes from `ownerUid` and `gid`, never from what was found at the path.
 *
 * Inside the queue the file is read again with `readUserFile` (same `follow` and `ownerUid`, so its refusals apply:
 * symlink, hard link, other owner, too large). With `expectedHash` the fresh hash must match, else `FileConflict`.
 * The folder is checked with lstat just before the open: it must be a real folder of `ownerUid`.
 */
export async function writeUserFile(
  file: string,
  bytes: Buffer,
  writeOpts: WriteOpts = {},
): Promise<{ hash: string; realPath: string }> {
  if (bytes.length > MAX_FILE_BYTES) throw new FileRefused("it is too large");
  const isRoot = writeOpts.isRoot ?? processIsRoot;
  // Fail closed: a root process that does not know the owner would leave a root-owned file in the user's folder.
  if (isRoot() && (writeOpts.ownerUid === undefined || writeOpts.gid === undefined))
    throw new FileRefused("the owner of the file is not known");

  const key = await queueKey(file, writeOpts.follow);
  return serial(key, () => replaceFile(file, bytes, key, writeOpts));
}
