/*
 * What this file is: it OPENS PROJECT FILES safely (list a folder, preview a file, download a file) inside one root
 * folder. How it differs from the transcript files: SessionCatalog.ts and the files it uses READ TRANSCRIPTS to find
 * sessions, their names and the paths they touched, and they never open the user's project files. This file never
 * reads a transcript. PinnedRoot.ts joins the two: it checks the session folder (or the touched file) and hands it to
 * this file to open.
 */
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { PathError, within } from "../shared/paths";
import { FileOpener } from "./FileOpener";
import type { OpenedFile } from "./FileOpener";
import { notFoundOr, realRoot, resolveParts, segments } from "./pathchecks";
import type { OpenHooks } from "./pathchecks";

export type { OpenHooks } from "./pathchecks";

// Files inside a session root, for preview and download. The node runs as its service account and serves any
// signed-in hub user, so the gate here is that a path stays inside the root. The caller (PinnedRoot.pin) checks
// that the root itself is inside the instance folder and hands over its real path. Every file is opened by its checked real path
// without following a final symlink and without blocking, and the open handle must be the file that was checked.

export interface Entry {
  name: string;
  kind: "dir" | "file" | "other";
  size?: number;
  mtime: string;
}
export interface Listing {
  path: string;
  parent: string | null;
  entries: Entry[];
}
export interface Preview {
  name: string;
  size: number;
  kind: "text" | "binary";
  text?: string;
  truncated?: boolean;
}
export interface Download {
  name: string;
  size: number;
  stream: ReadableStream<Uint8Array>;
  close(): void;
}
export const PREVIEW_LIMIT = 512 * 1024;
/** The hub reads at most 1 MB of a JSON answer, so a preview stays below this many bytes once encoded. */
export const PREVIEW_JSON_LIMIT = 900_000;
const SNIFF_BYTES = 8 * 1024;
const CHUNK = 64 * 1024;

/** Real path of `rel` inside `root`. Throws PathError for a path outside the root, a missing path, or a bad character. */
export async function resolveIn(root: string, rel: string): Promise<string> {
  const parts = segments(rel);
  return resolveParts(await realRoot(root), parts);
}

/** Opens a regular file inside the root and proves the handle is the file that was checked. */
async function openChecked(root: string, rel: string, hooks?: OpenHooks): Promise<OpenedFile> {
  return (await FileOpener.check(root, rel, hooks)).open();
}

async function mapLimit<Value>(items: Value[], limit: number, fn: (value: Value) => Promise<void>): Promise<void> {
  let next = 0;

  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function kindOf(st: { isDirectory(): boolean; isFile(): boolean }): Entry["kind"] {
  return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
}

/** Reads the names of a folder and the stat of each entry. Links that leave the root or dangle are left out. */
interface Lister {
  names: string[];
  entry(name: string): Promise<{ isDirectory(): boolean; isFile(): boolean; size: number; mtime: Date } | undefined>;
  close(): Promise<void>;
}

/** By path: where the host has no /proc/self/fd. */
function pathLister(dir: string, top: string, names: string[]): Lister {
  return {
    names,
    async entry(name) {
      const full = join(dir, name);
      let st = await lstat(full);

      if (st.isSymbolicLink()) {
        if (!within(await realpath(full), top)) return undefined;
        st = await stat(full);
      }

      return st;
    },
    close: async () => {},
  };
}

const isLink = (path: string): Promise<boolean> =>
  lstat(path).then(
    (st) => st.isSymbolicLink(),
    () => false,
  );

/** Opens a folder without following a link. A folder that became a symlink after the check is 403. */
async function openNoFollow(dir: string): Promise<FileHandle> {
  try {
    return await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // The folder became a symlink after the check: Linux gives ELOOP, or ENOTDIR when O_DIRECTORY sees the link.
    if (code === "ELOOP") throw new PathError(403, "path outside the session folder");
    if (code === "ENOTDIR" && (await isLink(dir))) throw new PathError(403, "path outside the session folder");
    throw notFoundOr(error, new PathError(400, "cannot read directory"));
  }
}

/** With procfs: open the folder without following a link, prove where the handle is, and read through the handle. */
async function fdLister(dir: string, top: string, fdPath: (fd: number) => Promise<string>): Promise<Lister> {
  const fileHandle = await openNoFollow(dir);

  try {
    const fdDir = `/proc/self/fd/${fileHandle.fd}`;
    let opened: string;

    try {
      opened = await fdPath(fileHandle.fd);
    } catch {
      throw new PathError(403, "cannot verify the opened folder");
    }

    if (!within(opened, top)) throw new PathError(403, "path outside the session folder");
    let names: string[];

    try {
      names = await readdir(fdDir);
    } catch (error) {
      throw notFoundOr(error, new PathError(400, "cannot read directory"));
    }

    return {
      names,
      async entry(name) {
        const full = join(fdDir, name);
        const st = await lstat(full);
        if (!st.isSymbolicLink()) return st;
        const real = await realpath(full);
        if (!within(real, top)) return undefined;
        return lstat(real);
      },
      close: () => fileHandle.close().catch(() => {}),
    };
  } catch (error) {
    await fileHandle.close().catch(() => {});
    throw error;
  }
}

/** The lister that the host allows: fdLister reads the folder through /proc/self/fd, so it needs a host with procfs. */
async function listerFor(dir: string, top: string, host: HostPlatform | undefined): Promise<Lister> {
  const fdPath = (host ?? HostPlatform.current()).fdPath;
  return fdPath ? fdLister(dir, top, fdPath) : pathLister(dir, top, await readdir(dir));
}

/** The lister of a folder that was checked to be one. The caller closes it. */
async function openLister(dir: string, top: string, hooks?: OpenHooks): Promise<Lister> {
  try {
    if (!(await stat(dir)).isDirectory()) throw new PathError(400, "not a directory");
    await hooks?.beforeOpen?.(dir);
    return await listerFor(dir, top, hooks?.host);
  } catch (error) {
    if (error instanceof PathError) throw error;
    throw notFoundOr(error, new PathError(400, "cannot read directory"));
  }
}

/** The entry of a name, or undefined when it is gone, dangling, unreadable or a link that leaves the root. */
async function entryOf(lister: Lister, name: string): Promise<Entry | undefined> {
  try {
    const st = await lister.entry(name);
    if (!st) return undefined;
    const kind = kindOf(st);
    const mtime = st.mtime.toISOString();
    return kind === "file" ? { name, kind, size: st.size, mtime } : { name, kind, mtime };
  } catch {
    return undefined; // gone, dangling, or unreadable: leave it out
  }
}

/** The entries of the folder in no set order. The lister is closed when the entries are read. */
async function entriesOf(lister: Lister, showHidden: boolean): Promise<Entry[]> {
  const entries: Entry[] = [];

  try {
    await mapLimit(
      lister.names.filter((name) => showHidden || !name.startsWith(".")),
      16,
      async (name) => {
        const entry = await entryOf(lister, name);
        if (entry) entries.push(entry);
      },
    );
  } finally {
    await lister.close();
  }

  return entries;
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Folders first. Then by lower case name, and by the exact name when the lower case names are equal. */
function compareEntries(left: Entry, right: Entry): number {
  const leftRank = left.kind === "dir" ? 0 : 1;
  const rightRank = right.kind === "dir" ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  return compareText(left.name.toLowerCase(), right.name.toLowerCase()) || compareText(left.name, right.name);
}

/** Lists a folder inside the root. Never opens a file. Links that leave the root or dangle are left out. */
export async function listIn(root: string, rel: string, showHidden: boolean, hooks?: OpenHooks): Promise<Listing> {
  const parts = segments(rel);
  // Hidden means a dot name at any segment, so a hidden folder is not listed unless hidden names are shown.
  if (!showHidden && parts.some((part) => part.startsWith("."))) throw new PathError(404, "path not found");
  const top = await realRoot(root, hooks?.exactRoot);
  const dir = await resolveParts(top, parts);
  const entries = await entriesOf(await openLister(dir, top, hooks), showHidden);
  entries.sort(compareEntries);
  return { path: parts.join("/"), parent: parts.length === 0 ? null : parts.slice(0, -1).join("/"), entries };
}

/** The number of bytes of the UTF-8 sequence that starts with this byte. */
function sequenceLength(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  return lead >= 0xc0 ? 2 : 1;
}

/** Drops an incomplete UTF-8 sequence at the end, left there when a read stopped inside a character. */
function trimPartialUtf8(uint8Array: Uint8Array): Uint8Array {
  let index = uint8Array.length - 1;
  while (index >= 0 && index > uint8Array.length - 4 && (uint8Array[index] & 0xc0) === 0x80) index--;
  if (index < 0) return uint8Array;
  const need = sequenceLength(uint8Array[index]);
  return uint8Array.length - index < need ? uint8Array.subarray(0, index) : uint8Array;
}

/** True for a C0 control byte that a text file does not normally hold (tab, newline, CR, form feed and ESC are fine). */
const oddControl = (code: number): boolean =>
  code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c && code !== 0x1b;

/** Binary when the window holds a zero byte, or when more than 10 percent of it is odd control bytes. */
function looksBinary(win: Uint8Array): boolean {
  if (win.includes(0)) return true;
  let odd = 0;
  for (const code of win) if (oddControl(code)) odd++;
  return odd * 10 > win.length;
}

const jsonBytes = (preview: Preview): number => Buffer.byteLength(JSON.stringify(preview));

/** The length to cut at, so that the text never ends on the first half of a surrogate pair. */
function wholePairs(text: string, count: number): number {
  const last = count > 0 ? text.charCodeAt(count - 1) : 0;
  return count < text.length && last >= 0xd800 && last <= 0xdbff ? count - 1 : count;
}

/** Cuts the text so that the encoded preview stays under PREVIEW_JSON_LIMIT. Escapes (`"`, controls) can double or sextuple a byte. */
function fitJson(options: Preview & { text: string }): Preview {
  if (jsonBytes(options) < PREVIEW_JSON_LIMIT) return options;
  const text = options.text;
  let lo = 0;
  let hi = text.length;

  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes({ ...options, text: text.slice(0, mid), truncated: true }) < PREVIEW_JSON_LIMIT) lo = mid;
    else hi = mid - 1;
  }

  const count = wholePairs(text, lo);
  return { ...options, text: text.slice(0, count), truncated: true };
}

/**
 * Reads at most PREVIEW_LIMIT + 1 bytes and returns text when the first 8 KB does not look binary and the bytes are
 * UTF-8. The text is cut so that the JSON answer fits the hub's limit.
 */
export async function previewIn(root: string, rel: string, hooks?: OpenHooks): Promise<Preview> {
  const { handle, name, size } = await openChecked(root, rel, hooks);

  try {
    const buf = new Uint8Array(PREVIEW_LIMIT + 1);
    let count = 0;

    while (count < buf.length) {
      const { bytesRead } = await handle.read(buf, count, buf.length - count, count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }

    const truncated = count > PREVIEW_LIMIT;
    let body: Uint8Array = buf.subarray(0, Math.min(count, PREVIEW_LIMIT));
    if (looksBinary(body.subarray(0, SNIFF_BYTES))) return { name, size, kind: "binary" };
    if (truncated) body = trimPartialUtf8(body);
    let text: string;

    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      return { name, size, kind: "binary" };
    }

    return fitJson(truncated ? { name, size, kind: "text", text, truncated } : { name, size, kind: "text", text });
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Opens a file for a streamed download. The handle closes at the end of the stream, on cancel, or on close(). */
export async function openDownload(root: string, rel: string, hooks?: OpenHooks): Promise<Download> {
  const { handle, name, size } = await openChecked(root, rel, hooks);
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    handle.close().catch(() => {});
  };

  let pos = 0;
  // Reads only the size seen at open, so the body matches a Content-Length taken from `size`.
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        controller.close();
        return;
      }

      const want = Math.min(CHUNK, size - pos);

      if (want <= 0) {
        close();
        controller.close();
        return;
      }

      try {
        const chunk = new Uint8Array(want);
        const { bytesRead } = await handle.read(chunk, 0, want, pos);

        if (bytesRead === 0) {
          close();
          controller.close();
          return;
        }

        pos += bytesRead;
        controller.enqueue(bytesRead === want ? chunk : chunk.subarray(0, bytesRead));
      } catch (caught) {
        close();
        controller.error(caught);
      }
    },
    cancel() {
      close();
    },
  });
  return { name, size, stream, close };
}
