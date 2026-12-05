import { HttpError } from "../shared/HttpError";
import type { PathRules } from "../shared/PathRules";

/** Which file a file or download request names: `path` (relative to the session folder) or `abs` (a touched file). */
export type FileTarget = { path: string } | { abs: string };

const MAX_ABS = 4096;

// A control character: the C0 controls and DEL (the C1 range is left out of \p{Cc}). For example "/tmp/a\nb" has a line
// feed and is refused with 400.
const CONTROL = /[^\P{Cc}\u0080-\u009f]/u;

function checkAbs(abs: string, rules: PathRules): void {
  if (abs.length > MAX_ABS || CONTROL.test(abs)) throw new HttpError(400, "invalid path");
  if (!rules.isAbsolute(abs)) throw new HttpError(400, "abs must be an absolute path");
}

/**
 * Exactly one of `path` and `abs`. An `abs` must be absolute (by the rules of the platform), at most 4096 characters, with
 * no control character. A refusal is 400.
 */
export function parseFileTarget(query: { path?: string; abs?: string }, rules: PathRules): FileTarget {
  const { path, abs } = query;
  if (path !== undefined && abs !== undefined) throw new HttpError(400, "give path or abs, not both");

  if (abs === undefined) {
    if (path === undefined) throw new HttpError(400, "path is required");
    return { path };
  }

  checkAbs(abs, rules);
  return { abs };
}
