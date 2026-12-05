import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

export type RepoKind = "git" | "github";

/** Larger than any real `.git/config`. A bigger file is not read. */
const MAX_CONFIG_BYTES = 256 * 1024;

function isGithubUrl(raw: string): boolean {
  const url = raw.trim();
  let authority: string;
  const match = /^(?:https?|ssh|git):\/\/([^/?#]*)/i.exec(url);

  if (match) {
    authority = match[1];
  } else if (!url.includes("://")) {
    // scp-like form: [user@]host:path
    const scpMatch = /^([^/:]+):/.exec(url);
    if (!scpMatch) return false;
    authority = scpMatch[1];
  } else {
    return false;
  }

  let host = authority.slice(authority.lastIndexOf("@") + 1);
  if (match) host = host.replace(/:\d*$/, "");
  return host.toLowerCase() === "github.com";
}

function stripComment(text: string): string {
  const position = text.search(/\s[#;]/);
  return (position === -1 ? text : text.slice(0, position)).trim();
}

function isBlankOrComment(line: string): boolean {
  return line === "" || line.startsWith("#") || line.startsWith(";");
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/** The value of a `url` or `pushurl` line, without comment and quotes. `undefined` for any other line. */
function remoteUrlValue(line: string): string | undefined {
  const eq = line.indexOf("=");
  if (eq === -1) return undefined;
  const key = line.slice(0, eq).trim().toLowerCase();
  if (key !== "url" && key !== "pushurl") return undefined;
  return unquote(stripComment(line.slice(eq + 1)));
}

/** True when a `[remote "..."]` section has a `url` or `pushurl` that points at github.com. */
function hasGithubRemote(text: string): boolean {
  let inRemote = false;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (isBlankOrComment(trimmed)) continue;

    if (trimmed.startsWith("[")) {
      inRemote = /^\[\s*remote\s+"/i.test(trimmed);
      continue;
    }

    const value = inRemote ? remoteUrlValue(trimmed) : undefined;
    if (value !== undefined && isGithubUrl(value)) return true;
  }

  return false;
}

async function openFolderNoFollow(dir: string): Promise<FileHandle | undefined> {
  try {
    return await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
}

async function openFileNoFollow(path: string): Promise<FileHandle | undefined> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined; // not found, or a symlink (ELOOP)
  }
}

/** The path that names the open folder inode, or the plain path where `/proc/self/fd` is not available. */
async function baseOf(dir: string, folder: FileHandle): Promise<string> {
  const viaProc = `/proc/self/fd/${folder.fd}`;

  try {
    await stat(viaProc);
    return viaProc;
  } catch {
    return dir; // No /proc: fall back to the path, as the comment on repoKind says.
  }
}

/** The text of the config file, or `undefined` when the file must not be read: not a plain file, too big or hard linked. */
async function readConfigText(file: FileHandle): Promise<string | undefined> {
  const info = await file.stat();
  // A hard link could be a file of another user, so only a file with one link is read.
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_CONFIG_BYTES) return undefined;
  // Read at most one byte over the stat size, so a file that grows after the stat still cannot pass the cap.
  const buf = Buffer.alloc(Math.min(info.size, MAX_CONFIG_BYTES) + 1);
  let count = 0;

  for (;;) {
    const { bytesRead } = await file.read(buf, count, buf.length - count, count);
    if (bytesRead === 0) break;
    count += bytesRead;
    if (count === buf.length) return undefined;
  }

  return buf.toString("utf8", 0, count);
}

/** Opens each step relative to the handle before it. Every handle that it opens goes into `handles`, for the caller to close. */
async function classifyFolder(dir: string, handles: FileHandle[]): Promise<RepoKind | undefined> {
  const folder = await openFolderNoFollow(dir);
  if (!folder) return undefined;
  handles.push(folder);
  const base = await baseOf(dir, folder);
  const git = await openFileNoFollow(join(base, ".git"));
  if (!git) return undefined; // a regular folder
  handles.push(git);
  if (!(await git.stat()).isDirectory()) return "git"; // a worktree or submodule pointer file, not read
  const gitDir = base === dir ? join(dir, ".git") : `/proc/self/fd/${git.fd}`;
  return await classifyRepo(gitDir, handles);
}

/** Classifies a repository by the config file in its `.git` folder. A config that cannot be read gives "git". */
async function classifyRepo(gitDir: string, handles: FileHandle[]): Promise<RepoKind> {
  const config = await openFileNoFollow(join(gitDir, "config"));
  if (!config) return "git";
  handles.push(config);
  const text = await readConfigText(config);
  if (text === undefined) return "git";
  return hasGithubRemote(text) ? "github" : "git";
}

/**
 * Classifies a folder: undefined for a regular folder, "git" for a repo with no GitHub remote, "github" for a repo
 * with a remote on github.com. Only the classification leaves this function, never config text or a URL.
 *
 * As root, these files are in folders the instance users control. Each step opens one component with
 * `O_NOFOLLOW` relative to the handle of the step before, through `/proc/self/fd/<fd>`, which names the open
 * inode and not a path. So a symlink swapped in for the folder, `.git` or `config` at any time is never followed.
 * Where `/proc/self/fd` is not available (not Linux, or not mounted), the reads use the path instead. Then only
 * the last component is protected, and a swapped parent folder can still be followed.
 * The folder itself must not be a symlink: the caller passes a real path.
 */
export async function repoKind(dir: string): Promise<RepoKind | undefined> {
  const handles: FileHandle[] = [];

  try {
    return await classifyFolder(dir, handles);
  } catch {
    return "git";
  } finally {
    for (const fileHandle of handles) await fileHandle.close().catch(() => {});
  }
}
