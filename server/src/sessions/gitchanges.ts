import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { asUser } from "../shared/asuser";
import type { Identity } from "../shared/asuser";
import type { Runner } from "../shared/runner";
import { ChangedFileList } from "./ChangedFileList";

/**
 * The files of a session folder that changed since the session started, read from git. It lists what git shows, and git
 * cannot tell who changed a file: a change by the user or by another session in the same folder is listed too.
 * `uncommitted`: changed in the work tree (also a new file that git does not know). `committed`: a commit since the
 * start changed it. `deleted`: a commit since the start removed it. The shape matches TouchedFile, so that the web
 * list can show both. `confirmed` is always true: the file is served by its path inside the checked session folder.
 */
export interface ChangedFile {
  path: string;
  inside: true;
  tool: "write" | "edit";
  at: string;
  confirmed: true;
  state: "uncommitted" | "committed" | "deleted";
}

const MAX_FILES = 2000;
const GIT_TIMEOUT_MS = 15_000;
/** A file whose time is this much before the start is not from the session. Clocks and file systems round. */
const SLACK_MS = 2000;

/**
 * Options that keep git from running a program that the repository names: `core.fsmonitor` is a command in the config
 * of the repository. No pager, no lock for a read, and no quoting of non-ASCII names.
 */
const SAFE = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "core.pager=cat",
];

export interface GitDeps {
  run: Runner;
  identity: Identity;
}

/** The user that git runs as: the identity of the instance, or this process with its PATH when the instance has none. */
export function gitIdentity(target: { identity?: Identity; home: string }): Identity {
  return target.identity ?? { home: target.home, path: process.env.PATH ?? "/usr/bin:/bin" };
}

/** The result of one git call as lines of NUL-separated text, or undefined when git failed or did not finish. */
async function git(gitDeps: GitDeps, cwd: string, args: string[]): Promise<string | undefined> {
  const user = asUser(gitDeps.identity, "git", [...SAFE, ...args]);
  const runResult = await gitDeps.run(user.cmd, user.args, {
    cwd,
    env: { ...user.env, GIT_OPTIONAL_LOCKS: "0" },
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return runResult.code === 0 && !runResult.timedOut ? runResult.stdout : undefined;
}

/** `git status -z` entries: "XY path", and a second path after it for a rename or a copy (skipped). */
export function parseStatus(out: string): { path: string; deleted: boolean }[] {
  const parts = out.split("\0");
  const res: { path: string; deleted: boolean }[] = [];

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part.length < 4 || part[2] !== " ") continue;
    // X is the state in the index, Y the state in the work tree.
    const states = [part[0], part[1]];
    if (states.includes("R") || states.includes("C")) index++;
    res.push({ path: part.slice(3), deleted: states.includes("D") });
  }

  return res;
}

interface Change {
  path: string;
  at: string;
  deleted: boolean;
}

/** Adds a change with a path and a time, unless a newer one of the same file is there. */
function keepNewest(seen: Map<string, Change>, change: Change): void {
  if (change.path && change.at && !seen.has(change.path)) seen.set(change.path, change);
}

/** `git log --name-status -z --format=%x01%cI` entries, newest commit first. A file keeps its newest commit only. */
export function parseLog(out: string): { path: string; at: string; deleted: boolean }[] {
  const parts = out.split("\0");
  const seen = new Map<string, { path: string; at: string; deleted: boolean }>();
  let at = "";

  for (let index = 0; index < parts.length; index++) {
    const replaced = parts[index].replace(/^\n/, "");

    if (replaced.startsWith("\x01")) {
      at = replaced.slice(1);
      continue;
    }

    if (!/^[A-Z]$/.test(replaced) || index + 1 >= parts.length) continue;
    keepNewest(seen, { path: parts[++index], at, deleted: replaced === "D" });
  }

  return [...seen.values()];
}

/**
 * The changed files of the folder `real` (the checked real root of the session) since `since` (an ISO time).
 * `label` is the lexical session folder: the paths in the answer start with it, as the Touched list does.
 * A folder that is not a git work tree, a failed call and a call that ran too long give an empty list.
 */
export async function changedIn(
  options: GitDeps & { real: string; label: string; since: string },
): Promise<ChangedFile[]> {
  const start = Date.parse(options.since);
  if (!Number.isFinite(start)) return [];
  const prefix = await git(options, options.real, ["rev-parse", "--show-prefix"]);
  if (prefix === undefined) return [];
  const list = new ChangedFileList(options.label, MAX_FILES);
  await addUncommitted(list, options, { prefix: prefix.trim(), start });
  await addCommitted(list, options, prefix.trim());
  return list.newestFirst();
}

/** The path below the folder of the repository that the session folder is, or undefined for a path elsewhere. */
function relativeTo(prefix: string, file: string): string | undefined {
  if (!prefix) return file;
  return file.startsWith(prefix) ? file.slice(prefix.length) : undefined;
}

/**
 * The time of the last write of a regular file, as an ISO time, only when it was written since the session started
 * (within the slack). A file that was already changed before the start is not from the session. Undefined for a file that
 * is gone, is not a regular file or is older.
 */
async function writtenSince(real: string, path: string, start: number): Promise<string | undefined> {
  try {
    const st = await lstat(join(real, path));
    return st.isFile() && st.mtimeMs >= start - SLACK_MS ? new Date(st.mtimeMs).toISOString() : undefined;
  } catch {
    return undefined; // gone between the two calls
  }
}

/** Adds the files that `git status` shows as changed in the work tree (also new files). A deleted file is not listed. */
async function addUncommitted(
  list: ChangedFileList,
  options: GitDeps & { real: string },
  since: { prefix: string; start: number },
): Promise<void> {
  const status = await git(options, options.real, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    ".",
  ]);

  for (const change of status === undefined ? [] : parseStatus(status)) {
    const relPath = relativeTo(since.prefix, change.path);
    if (relPath === undefined || change.deleted) continue;
    const at = await writtenSince(options.real, relPath, since.start);
    if (at !== undefined) list.add(relPath, at, "uncommitted");
    if (list.full) break;
  }
}

/** Adds the files that a commit since the start changed or removed. A file that is already listed stays as it is. */
async function addCommitted(
  list: ChangedFileList,
  options: GitDeps & { real: string; since: string },
  prefix: string,
): Promise<void> {
  const log = await git(options, options.real, [
    "log",
    `--since=${options.since}`,
    "--no-renames",
    "--name-status",
    "-z",
    "--format=%x01%cI",
    "--",
    ".",
  ]);

  for (const commit of log === undefined ? [] : parseLog(log)) {
    const relPath = relativeTo(prefix, commit.path);
    if (relPath !== undefined) list.add(relPath, commit.at, commit.deleted ? "deleted" : "committed");
    if (list.full) break;
  }
}
