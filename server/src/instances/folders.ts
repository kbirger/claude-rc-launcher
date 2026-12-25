import type { Dirent } from "node:fs";
import { mkdir, readdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { HttpError } from "../shared/HttpError";
import { PathError, resolveWithinRoots } from "../shared/paths";
import { adoptNewDir } from "./ownedir";
import type { AdoptDir } from "./ownedir";
import { repoKind } from "./repokind";
import type { RepoKind } from "./repokind";
import type { TrustCheck } from "./trustcover";

export interface DirEntry {
  name: string;
  path: string;
  trusted?: boolean;
  kind?: RepoKind;
}
export interface DirListing {
  path: string;
  parent: string | null;
  /** The trust of the listed folder itself. The roots view has none. */
  trusted?: boolean;
  dirs: DirEntry[];
}

/** Runs fn over items with at most `limit` calls in flight. */
async function mapLimit<Value>(items: Value[], limit: number, fn: (value: Value) => Promise<void>): Promise<void> {
  let next = 0;

  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function resolveChecked(input: string, roots: string[]): Promise<string> {
  try {
    return await resolveWithinRoots(input, roots);
  } catch (error) {
    if (error instanceof PathError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

async function realRoots(roots: string[]): Promise<string[]> {
  const out: string[] = [];

  for (const root of roots) {
    try {
      out.push(await realpath(resolve(root)));
    } catch {
      // missing root: skip
    }
  }

  return out;
}

function sameDir(path: string, right: string): boolean {
  return HostPlatform.current().paths.same(path, right);
}

/** What `listDirs` may use besides the folder: a trust check, and a way to tell the kind of a folder. */
export interface ListDirsOptions {
  trusted?: TrustCheck;
  classify?: (absPath: string) => Promise<RepoKind | undefined>;
}

/** A folder of a listing, with the real path that trust and kind are judged on. */
interface Candidate {
  entry: DirEntry;
  real: string;
}

/** The `trusted` field of a folder, or no field without a trust check. */
async function trustField(real: string, trusted: TrustCheck | undefined): Promise<{ trusted?: boolean }> {
  return trusted ? { trusted: await trusted(real) } : {};
}

function rootEntries(realRootPaths: string[], trusted?: TrustCheck): Promise<DirEntry[]> {
  return Promise.all(
    realRootPaths.map(async (realRoot) => ({
      name: realRoot,
      path: realRoot,
      ...(await trustField(realRoot, trusted)),
    })),
  );
}

async function readEntries(resolved: string) {
  try {
    return await readdir(resolved, { withFileTypes: true });
  } catch {
    throw new HttpError(400, "cannot read directory");
  }
}

/** The real path of a link that must be a folder inside the roots, or `undefined` for a link to omit. */
async function linkTarget(full: string, roots: string[]): Promise<string | undefined> {
  try {
    return await resolveWithinRoots(full, roots);
  } catch {
    return undefined; // links that escape the roots, dangle, or are not directories
  }
}

/** The real path of a folder or of a link to a folder. `undefined` for a file or a link to omit. */
async function realPathOf(dirent: Dirent, full: string, roots: string[]): Promise<string | undefined> {
  if (dirent.isDirectory()) return full;
  if (dirent.isSymbolicLink()) return linkTarget(full, roots);
  return undefined;
}

// Trust is judged on the real path, as `start` does, so a link shares its target's flag.
async function listCandidates(
  resolved: string,
  roots: string[],
  showHidden: boolean,
  trusted?: TrustCheck,
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];

  for (const dirent of await readEntries(resolved)) {
    if (!showHidden && dirent.name.startsWith(".")) continue;
    const full = join(resolved, dirent.name);
    const real = await realPathOf(dirent, full, roots);
    if (real === undefined) continue;
    candidates.push({ entry: { name: dirent.name, path: full, ...(await trustField(real, trusted)) }, real });
  }

  return candidates;
}

// A failure for one entry leaves that entry without a kind. It never fails the listing.
async function addKinds(
  candidates: Candidate[],
  classify: (absPath: string) => Promise<RepoKind | undefined>,
): Promise<void> {
  await mapLimit(candidates, 16, async (candidate) => {
    try {
      const kind = await classify(candidate.real);
      if (kind) candidate.entry.kind = kind;
    } catch {
      // no kind
    }
  });
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const byName = (left: DirEntry, right: DirEntry): number =>
  compareText(left.name.toLowerCase(), right.name.toLowerCase()) || compareText(left.name, right.name);

export async function listDirs(
  path: string | undefined,
  roots: string[],
  showHidden = false,
  options: ListDirsOptions = {},
): Promise<DirListing> {
  const { trusted, classify = repoKind } = options;

  if (path === undefined) {
    return { path: "", parent: null, dirs: await rootEntries(await realRoots(roots), trusted) };
  }

  const resolved = await resolveChecked(path, roots);
  const candidates = await listCandidates(resolved, roots, showHidden, trusted);
  await addKinds(candidates, classify);
  const dirs = candidates.map((candidate) => candidate.entry).sort(byName);
  const isRoot = (await realRoots(roots)).some((realRoot) => sameDir(realRoot, resolved));
  const parent = isRoot ? null : dirname(resolved);
  return { path: resolved, parent, ...(await trustField(resolved, trusted)), dirs };
}

const BAD_NAME = /[^\P{Cc}\u0080-\u009f]|[/\\]/u;

export function isValidDirName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !name.startsWith(".") &&
    !BAD_NAME.test(name)
  );
}

export interface DirOwner {
  uid: number;
  gid: number;
}

/** Who gets the new folder, and how. Without an owner the folder stays with the server user. */
export interface MakeDirOwnership {
  owner?: DirOwner;
  // Checks the new folder through an open handle and changes the owner through it, so a symlink, file or
  // foreign folder renamed onto the name is refused instead of given to the user.
  adoptDir?: AdoptDir;
}

async function createDirectory(target: string): Promise<void> {
  try {
    await mkdir(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new HttpError(409, "already exists");
    throw new HttpError(400, "cannot create directory");
  }
}

/** Gives the new folder to its owner. When that fails, the folder is removed. */
async function giveToOwner(target: string, owner: DirOwner, adoptDir: AdoptDir): Promise<void> {
  try {
    // The name itself, not its real path: the open must not follow a symlink put in its place.
    await adoptDir(target, owner);
  } catch (caught) {
    console.error("owner change of new directory failed:", caught);
    // Not recursive, and by the name: a symlink there makes rmdir fail instead of removing its target.
    await rmdir(target).catch(() => {});
    throw new HttpError(500, "cannot set directory owner");
  }
}

export async function makeDir(
  parent: string,
  name: string,
  roots: string[],
  ownership: MakeDirOwnership = {},
): Promise<{ path: string }> {
  if (!isValidDirName(name)) {
    throw new HttpError(400, "invalid directory name");
  }

  const resolved = await resolveChecked(parent, roots);
  const target = join(resolved, name);
  await createDirectory(target);
  const real = await realpath(target);
  await resolveChecked(real, roots);
  if (ownership.owner) await giveToOwner(target, ownership.owner, ownership.adoptDir ?? adoptNewDir);
  return { path: real };
}
