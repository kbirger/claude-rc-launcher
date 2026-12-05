import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { HostPlatform } from "../shared/HostPlatform";
import { PathError, within } from "../shared/paths";

/**
 * `beforeOpen` is a test seam that runs between the path check and the open. `exactRoot` requires the root to be a
 * real path already (as sessionapi checked it): a root that became a link since then is 404. `exactPath` refuses a
 * path that goes through any link below the root, even one that stays inside it (a touched file outside the session
 * folder: its parent is the root, and a link would name a file that is not on the touched list). With `exactPath` a
 * file that has more than one hard link is 404 as well.
 */
export interface OpenHooks {
  beforeOpen?: (real: string) => Promise<void>;
  exactRoot?: boolean;
  exactPath?: boolean;
  /** Tests: the host facts. Defaults to the host of this process. */
  host?: HostPlatform;
}

// A control character: the C0 controls and DEL (the C1 range is left out of \p{Cc}).
const CONTROL = /[^\P{Cc}\u0080-\u009f]/u;

/** A leading separator, an absolute path of this host, or a Windows drive. */
function looksAbsolute(rel: string): boolean {
  return rel.startsWith("/") || rel.startsWith("\\") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel);
}

/** Splits a relative path into its names. Refuses absolute paths, `..`, and bad characters. */
export function segments(rel: string): string[] {
  if (typeof rel !== "string") throw new PathError(400, "path required");
  if (CONTROL.test(rel)) throw new PathError(400, "invalid characters in path");

  if (looksAbsolute(rel)) {
    throw new PathError(400, "path must be relative");
  }

  // A colon on Windows names a drive or an alternate data stream.
  const rules = HostPlatform.current().paths;
  if (rules.family === "win32" && rel.includes(":")) throw new PathError(400, "invalid characters in path");
  const parts = rules.split(rel).filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) throw new PathError(403, "path outside the session folder");
  return parts;
}

/** A missing path is 404. Any other error gives the fallback. */
export function notFoundOr(error: unknown, fallback: PathError): PathError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return new PathError(404, "path not found");
  return fallback;
}

export async function realRoot(root: string, exact = false): Promise<string> {
  let top: string;

  try {
    top = await realpath(resolve(root));
  } catch (error) {
    throw notFoundOr(error, new PathError(400, "session folder not accessible"));
  }

  // A root swapped for a link to the filesystem root after the caller's check.
  if (dirname(top) === top) throw new PathError(404, "session folder not found");
  // A root swapped for a link to any other place after the caller's check.
  if (exact && !(within(top, resolve(root)) && within(resolve(root), top)))
    throw new PathError(404, "session folder not found");
  return top;
}

export async function resolveParts(real: string, parts: string[]): Promise<string> {
  let target: string;

  try {
    target = await realpath(join(real, ...parts));
  } catch (error) {
    throw notFoundOr(error, new PathError(400, "path not accessible"));
  }

  if (!within(target, real)) throw new PathError(403, "path outside the session folder");
  return target;
}

interface Ident {
  dev: bigint;
  ino: bigint;
}

/** Same dev and ino, compared as bigints. On Windows an ino of 0 means the identity is unknown, so it is not refused there. */
export function sameFile(ident: Ident, right: Ident): boolean {
  if (ident.ino === 0n || right.ino === 0n)
    return HostPlatform.current().paths.family === "win32" && ident.ino === right.ino && ident.dev === right.dev;
  return ident.dev === right.dev && ident.ino === right.ino;
}
