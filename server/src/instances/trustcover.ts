import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { hasOwn, isObject } from "../shared/requests";

/** Says whether an absolute folder is trusted. */
export type TrustCheck = (absPath: string) => boolean | Promise<boolean>;

/** Whether the entry of this folder itself says that the trust dialog was accepted. */
function acceptsTrust(projects: Record<string, unknown>, folder: string): boolean {
  if (!hasOwn(projects, folder)) return false;
  const project = projects[folder];
  return isObject(project) && project.hasTrustDialogAccepted === true;
}

/**
 * Whether the folder holds a `.git` of any kind: a folder, a file (worktree, submodule) or a link. If the disk does not
 * say, the answer is yes: the person then gets a trust question that was not needed, and not a start that fails.
 */
async function holdsGit(folder: string): Promise<boolean> {
  try {
    await lstat(join(folder, ".git"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Whether the `.claude.json` document trusts `folder`, by the rule of `claude` (tested with 2.1.358): the folder or a
 * parent has an accepted entry, and no git repository starts between the two. A trusted parent does not cover a
 * repository below it. A folder inside a repository is covered by the entry of the repository.
 *
 * `claude` also accepts a linked worktree when its main repository is trusted. This check does not follow that link, so
 * such a worktree gets a question that was not needed. `folder` is in the spelling of the document keys.
 */
export async function isTrustCovered(
  doc: unknown,
  folder: string,
  dirname: (path: string) => string,
): Promise<boolean> {
  if (!isObject(doc) || !isObject(doc.projects)) return false;
  const below: string[] = [];
  let current = folder;

  while (!acceptsTrust(doc.projects, current)) {
    const parent = dirname(current);
    if (parent === current) return false;
    below.push(current);
    current = parent;
  }

  for (const untrusted of below) {
    if (await holdsGit(untrusted)) return false;
  }

  return true;
}
