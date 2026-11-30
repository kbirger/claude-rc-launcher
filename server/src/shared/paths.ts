import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { PathRules } from "./PathRules";

export class PathError extends Error {
  status: 400 | 403 | 404;
  constructor(status: 400 | 403 | 404, message: string) {
    super(message);
    this.name = "PathError";
    this.status = status;
  }
}

// A control character: the C0 controls and DEL (the C1 range is left out of \p{Cc}).
const CONTROL = /[^\P{Cc}\u0080-\u009f]/u;

/** True when `target` is `root` or inside it. Both must be resolved paths. */
export function within(target: string, root: string): boolean {
  // TODO(Task 2): the host platform comes from HostPlatform.current().
  return PathRules.for(process.platform).within(target, root);
}

/** Resolve `input` to its realpath and require it to be an existing directory inside one of `roots`. */
export async function resolveWithinRoots(input: string, roots: string[]): Promise<string> {
  if (typeof input !== "string" || input.length === 0) throw new PathError(400, "path required");
  if (CONTROL.test(input)) throw new PathError(400, "invalid characters in path");
  if (!isAbsolute(input)) throw new PathError(400, "path must be absolute");

  let real: string;

  try {
    real = await realpath(resolve(input));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new PathError(404, "path not found");
    throw new PathError(400, "path not accessible");
  }

  const realRoots: string[] = [];

  for (const root of roots) {
    try {
      realRoots.push(await realpath(resolve(root)));
    } catch {
      // unusable root: ignore
    }
  }

  if (!realRoots.some((realRoot) => within(real, realRoot))) throw new PathError(403, "path outside allowed roots");

  let st;

  try {
    st = await stat(real);
  } catch {
    throw new PathError(404, "path not found");
  }

  if (!st.isDirectory()) throw new PathError(400, "not a directory");
  return real;
}

/** Pseudo file systems of the node itself: reading there shows its memory, environment and devices. */
const PSEUDO = ["/proc", "/sys", "/dev"];

/** True when `p` is `dir` or inside it, with the path rules of `platform` (no case on Windows). */
function under(child: string, dir: string, rules: PathRules): boolean {
  return rules.within(child, rules.resolve(dir));
}

/**
 * True for an absolute path that a session never gets to read through `abs`, even when it wrote the file there.
 * On Windows only a drive-letter path is served (`C:\...`): a UNC path (`\\server\share`, `//server/share`) would
 * make the service account sign in to that server and can leak its NTLM credentials, and a device path (`\\?\`,
 * `\\.\`) skips the normal path rules. A colon after the drive names an alternate data stream. Elsewhere /proc, /sys
 * and /dev are refused. `dirs` (the node's own state folders) are refused on every platform.
 */
export function absRefused(
  target: string,
  options: { platform?: NodeJS.Platform; dirs?: readonly string[] } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const rules = PathRules.for(platform);
  let full: string;

  if (rules.family === "win32") {
    // Two separators of any kind at the start: UNC, or a device path. Checked on the text before it is resolved.
    if (/^[\\/]{2}/.test(target)) return true;
    full = rules.resolve(target);
    if (!/^[A-Za-z]:\\/.test(full) || full.slice(2).includes(":")) return true;
  } else {
    full = rules.resolve(target);
    if (PSEUDO.some((pseudo) => under(full, pseudo, rules))) return true;
  }

  return (options.dirs ?? []).some((dir) => under(full, dir, rules));
}
