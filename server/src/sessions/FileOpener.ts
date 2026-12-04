import type { BigIntStats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { PathError, within } from "../shared/paths";
import { OPEN_READ_NO_FOLLOW } from "./openflags";
import { notFoundOr, realRoot, resolveParts, sameFile, segments } from "./pathchecks";
import type { OpenHooks } from "./pathchecks";

const OUTSIDE = "path outside the session folder";

/** A regular file that was opened and proven to be the file that was checked. */
export interface OpenedFile {
  handle: FileHandle;
  name: string;
  size: number;
}

/** The stat of a regular file. With `exactPath` a file with a second hard link is 404 too. */
async function statRegular(real: string, exactPath: boolean): Promise<BigIntStats> {
  let found;

  try {
    found = await stat(real, { bigint: true });
  } catch (error) {
    throw notFoundOr(error, new PathError(400, "path not accessible"));
  }

  if (!found.isFile()) throw new PathError(400, "not a file");
  // A file with a second hard link could be named on the touched list by its other name: 404, like an untouched file.
  if (exactPath && found.nlink > 1n) throw new PathError(404, "path not found");
  return found;
}

/** Opens without following a final link and without blocking. A final name that became a link is 403. */
async function openNoFollow(real: string): Promise<FileHandle> {
  try {
    return await open(real, OPEN_READ_NO_FOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ELOOP: the final name became a symlink after the check.
    if (code === "ELOOP" || code === "EMLINK") throw new PathError(403, OUTSIDE);
    throw notFoundOr(error, new PathError(400, "cannot open file"));
  }
}

/** The place of a file that passed the checks before the open: the real root, the names, the real file and its stat. */
interface CheckedPlace {
  top: string;
  parts: string[];
  real: string;
  before: BigIntStats;
}

/**
 * Opens one regular file inside a root and proves the handle is the file that was checked. `check` does every test that
 * needs no open handle. `open` then opens the file and checks the handle: same file as before, still at the same
 * place, and (where the host can tell) really inside the root.
 */
export class FileOpener {
  private constructor(
    private readonly place: CheckedPlace,
    private readonly hooks: OpenHooks | undefined,
  ) {}

  /** The checks before the open: the path, the real root, the real file, and that it is a regular file. */
  static async check(root: string, rel: string, hooks?: OpenHooks): Promise<FileOpener> {
    const parts = segments(rel);
    const top = await realRoot(root, hooks?.exactRoot);
    const real = await resolveParts(top, parts);
    if (hooks?.exactPath && real !== join(top, ...parts)) throw new PathError(403, OUTSIDE);
    const before = await statRegular(real, hooks?.exactPath === true);
    return new FileOpener({ top, parts, real, before }, hooks);
  }

  async open(): Promise<OpenedFile> {
    await this.hooks?.beforeOpen?.(this.place.real);
    const handle = await openNoFollow(this.place.real);

    try {
      const opened = await this.verify(handle);
      return { handle, name: this.place.parts[this.place.parts.length - 1], size: Number(opened.size) };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  /** The stat of the handle, once it is proven to be the file that was checked. */
  private async verify(handle: FileHandle): Promise<BigIntStats> {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new PathError(400, "not a file");
    if (!sameFile(opened, this.place.before)) throw new PathError(403, OUTSIDE);
    // Checked again on the open handle: a link made after the first check.
    if (this.hooks?.exactPath && opened.nlink > 1n) throw new PathError(404, "path not found");
    await this.confirmStillThere(opened);
    await this.confirmInsideRoot(handle);
    return opened;
  }

  /**
   * The path must still lead to the same place and the same file once the handle is open (the only check on
   * Windows, where there is no /proc and an ino can be 0).
   */
  private async confirmStillThere(opened: BigIntStats): Promise<void> {
    let again: string;

    try {
      again = await realpath(join(this.place.top, ...this.place.parts));
    } catch {
      throw new PathError(403, OUTSIDE);
    }

    if (again !== this.place.real) throw new PathError(403, OUTSIDE);
    let now;

    try {
      now = await stat(again, { bigint: true });
    } catch {
      throw new PathError(403, OUTSIDE);
    }

    if (!sameFile(now, opened)) throw new PathError(403, OUTSIDE);
  }

  /** Where the host can name the file behind a handle, that file must be inside the root. */
  private async confirmInsideRoot(handle: FileHandle): Promise<void> {
    const fdPath = (this.hooks?.host ?? HostPlatform.current()).fdPath;
    if (!fdPath) return;
    let opened: string;

    try {
      opened = await fdPath(handle.fd);
    } catch {
      throw new PathError(403, "cannot verify the opened file");
    }

    if (!within(opened, this.place.top)) throw new PathError(403, OUTSIDE);
  }
}
