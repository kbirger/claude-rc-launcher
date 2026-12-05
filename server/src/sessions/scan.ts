/*
 * Which transcripts belong to an instance folder. This file only READS TRANSCRIPTS. See docs/session-files.md.
 * scan reads only the start of each file, up to the first record that has a cwd (the session folder and branch).
 */
import { isAbsolute, join, resolve } from "node:path";
import { within } from "../shared/paths";
import { HeadScan } from "./HeadScan";
import type { Head } from "./HeadScan";
import { encodeProjectDir, encodeUnits, MAX_ENCODED, SESSION_ID, trimSeparators, WORKTREE_MARK } from "./transcript";
import type { TranscriptFs } from "./transcriptfs";

/**
 * One transcript that belongs to the instance folder, as scan found it: the session id, the transcript file, its
 * modification time and size (for the name cache), the session folder from its first cwd (`root`, lexical), whether it came
 * from a work tree folder, and the branch and start time of that first record. No file of the project is read for it.
 * `clearedAt` is set when the transcript starts with a `/clear` command: the time of that command record (epoch ms).
 */
export interface Found {
  id: string;
  file: string;
  mtimeMs: number;
  size?: number;
  root: string;
  worktree: boolean;
  branch?: string;
  startedAt?: string;
  clearedAt?: number;
  /** The `entrypoint` of the first record with a cwd ("cli", "sdk-cli", ...), only a string of 1 to 32 characters. */
  entrypoint?: string;
}

/** A project folder to look in, and the folder that the first cwd of a session in it must be inside. */
interface Folder {
  dir: string;
  allowed: string;
  worktree: boolean;
}

const MAX_ENTRYPOINT = 32;

/**
 * The project folders of `path`: the main folder, then the work tree folders. A work tree folder is named by encoding
 * `<path>/.claude/worktrees/<name>`, which can pass 200 characters and then be cut and hashed, so its name may not hold
 * the whole marker. Its first 200 characters always start with (e + marker).slice(0, 200), where e is the untruncated
 * project name, so that is the cheap test that cannot miss.
 * The name filter can let lookalikes through: /work/proj/.claude/worktrees-old/x, the sibling /work/proj--claude-worktrees-x,
 * or any project with the same first 200 encoded characters when the path is 200 or longer. The gate is the check of the
 * first cwd (`within` the <path>/.claude/worktrees folder).
 */
async function foldersOf(options: {
  home: string;
  path: string;
  fs: TranscriptFs;
  projects?: string[];
}): Promise<Folder[]> {
  const base = join(options.home, ".claude", "projects");
  const enc = encodeProjectDir(options.path);
  const prefix = (encodeUnits(trimSeparators(options.path)) + WORKTREE_MARK).slice(0, MAX_ENCODED);
  const folders: Folder[] = [{ dir: join(base, enc), allowed: options.path, worktree: false }];

  try {
    for (const name of options.projects ?? (await options.fs.readdir(base))) {
      if (name !== enc && name.startsWith(prefix)) {
        folders.push({ dir: join(base, name), allowed: join(options.path, ".claude", "worktrees"), worktree: true });
      }
    }
  } catch {
    // no projects folder
  }

  return folders;
}

/**
 * The file names to look at in a folder. One session id names one file, so with `only` the folder is not listed: a
 * file that is not there fails the stat. A folder that cannot be listed gives none.
 */
async function namesIn(fs: TranscriptFs, folder: Folder, only: string | undefined): Promise<string[]> {
  try {
    return only ? [`${only}.jsonl`] : await fs.readdir(folder.dir);
  } catch {
    return [];
  }
}

/** The session id of a file name `<id>.jsonl`, or undefined for any other name or an id that is not the one asked for. */
function sessionIdOf(name: string, only: string | undefined): string | undefined {
  if (!name.endsWith(".jsonl")) return undefined;
  const id = name.slice(0, -".jsonl".length);
  if (!SESSION_ID.test(id) || (only && id !== only)) return undefined;
  return id;
}

async function statOf(fs: TranscriptFs, file: string): Promise<{ mtimeMs: number; size?: number } | undefined> {
  try {
    const stat = await fs.stat(file);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

/** The session folder from the first cwd, only when it is absolute and inside the folder that is allowed. */
function rootOf(head: Head, folder: Folder): string | undefined {
  const { cwd } = head.first;
  // A relative cwd would resolve against the node's own working folder.
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return undefined;
  const root = resolve(cwd);
  // The folder name rule is lossy, so check the real cwd.
  return within(root, resolve(folder.allowed)) ? root : undefined;
}

function isShortEntrypoint(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ENTRYPOINT;
}

/** The fields of a Found that come from the first record of the transcript. */
function factsOf(head: Head): Pick<Found, "branch" | "startedAt" | "clearedAt" | "entrypoint"> {
  const { first, clearedAt } = head;
  const { entrypoint } = first;
  return {
    branch: typeof first.gitBranch === "string" && first.gitBranch ? first.gitBranch : undefined,
    startedAt: typeof first.timestamp === "string" ? first.timestamp : undefined,
    ...(clearedAt === undefined ? {} : { clearedAt }),
    ...(isShortEntrypoint(entrypoint) ? { entrypoint } : {}),
  };
}

/** The transcript of one file name in a folder, or undefined when it is not a session of this instance folder. */
async function foundIn(
  fs: TranscriptFs,
  folder: Folder,
  name: string,
  only: string | undefined,
): Promise<Found | undefined> {
  const id = sessionIdOf(name, only);
  if (id === undefined) return undefined;
  const file = join(folder.dir, name);
  const stat = await statOf(fs, file);
  if (!stat) return undefined;
  const head = await HeadScan.read(fs, file);
  if (!head) return undefined;
  const root = rootOf(head, folder);
  return root === undefined ? undefined : { id, file, ...stat, root, worktree: folder.worktree, ...factsOf(head) };
}

/**
 * Find every transcript for `path`: the main folder and the work tree folders. Keep a session only when its first cwd
 * fits. It does not scan for touched files: it reads only the head of each transcript, up to the first record with a
 * cwd. With `only` it looks at that one session id. A caller that scans one home many times can give `projects`, the
 * names in its `.claude/projects` folder.
 */
export async function scan(options: {
  home: string;
  path: string;
  fs: TranscriptFs;
  only?: string;
  projects?: string[];
}): Promise<Found[]> {
  const out: Found[] = [];

  for (const folder of await foldersOf(options)) {
    for (const name of await namesIn(options.fs, folder, options.only)) {
      const found = await foundIn(options.fs, folder, name, options.only);
      if (found) out.push(found);
    }
  }

  return newestPerId(out);
}

/**
 * One entry for each session id. A session that moves into a work tree leaves its transcript in the old project folder
 * and starts a copy in the work tree folder, so one id can have two files. Callers key their rows on the id, so the
 * newest file wins. On equal times the first found stays: the main folder is scanned first.
 */
function newestPerId(found: readonly Found[]): Found[] {
  const byId = new Map<string, Found>();

  for (const item of found) {
    const known = byId.get(item.id);
    if (!known || item.mtimeMs > known.mtimeMs) byId.set(item.id, item);
  }

  return [...byId.values()];
}
