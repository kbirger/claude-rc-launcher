import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import type { IdentityFor } from "../../shared/asuser";
import { HttpError } from "../../shared/HttpError";
import type { UserDirectory } from "../../shared/users";
import { switchedIdentity } from "./asuser";
import { runAsFor } from "./unit";

// What the SSH wiring of a Linux node needs besides its parts (LinuxNodeSsh.ts): the identity of an account, and the
// removal of the files that a grant left.

/**
 * The files of a grant, and the sockets left in the staging folder `.stage`. The control socket and the agent socket of
 * an instance also end in `.sock`, but they are made after the clean-up.
 */
const GRANT_FILE_RE = /\.(sock|config|known_hosts|pub)$/;

/** The identity of an account of the machine: its home and a uid and gid that are always set. Rejects an unknown account with a 400. */
export function accountIdentity(
  cfg: Config,
  users: UserDirectory,
  isRoot: () => boolean,
  ownUid: () => number | undefined,
): IdentityFor {
  return async (account) => {
    const systemUser = account === undefined ? undefined : await users.lookup(account);
    if (!systemUser) throw new HttpError(400, "unknown user");
    const { home, path } = runAsFor(cfg, systemUser);
    if (isRoot()) return switchedIdentity({ home, path }, systemUser.uid, systemUser.gid);
    // Not root: the node can run a command only as itself. A uid that is not set would mean the node user, so any other account is refused.
    if (ownUid() === systemUser.uid) return { home, path };
    throw new HttpError(400, "this node cannot run as that account");
  };
}

/**
 * Removes the grant files in `<dir>/*`/. It looks at each path with lstat and never follows a link: a link that
 * looks like a grant file is removed itself, and a folder that is a link is left alone.
 */
export async function removeGrantFiles(dir: string): Promise<void> {
  const isRealDirectory = async (path: string) => {
    try {
      return (await lstat(path)).isDirectory();
    } catch {
      return false;
    }
  };

  if (!(await isRealDirectory(dir))) return;

  for (const folder of await readdir(dir)) {
    const folderPath = join(dir, folder);
    if (!(await isRealDirectory(folderPath))) continue;

    for (const name of await readdir(folderPath)) {
      if (!GRANT_FILE_RE.test(name)) continue;
      const path = join(folderPath, name);
      if (await isRealDirectory(path)) continue;
      await rm(path, { force: true });
    }
  }
}
