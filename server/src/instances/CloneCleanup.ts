import { rm, rmdir } from "node:fs/promises";
import { asUser } from "../shared/asuser";
import type { Identity } from "../shared/asuser";
import type { Runner } from "../shared/runner";
import { firstLine } from "./commandtext";

const CLEANUP_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Removes the folder of a failed clone, and never as root: the instance user controls it, so a recursive walk as root is
 * not safe. Only an identity without uid and gid is the node's own user. For any other identity `asUser` runs `rm`, or
 * refuses.
 */
export class CloneCleanup {
  constructor(private readonly run: Runner) {}

  async remove(identity: Identity, target: string): Promise<void> {
    if (identity.uid === undefined && identity.gid === undefined) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
      return;
    }

    const rmError = await this.removeAsUser(identity, target);
    await this.removeEmptyFolder(target, rmError);
  }

  /** The text of the failure of `rm`, or an empty string when it worked. */
  private async removeAsUser(identity: Identity, target: string): Promise<string> {
    try {
      // GNU rm works relative to open folders, so a folder swapped for a symlink during the walk is not followed.
      const user = asUser(identity, "rm", ["-rf", "--", target]);
      const runResult = await this.run(user.cmd, user.args, { env: user.env, timeoutMs: CLEANUP_TIMEOUT_MS });
      if (runResult.code === 0) return "";
      return runResult.timedOut ? "timed out" : firstLine(runResult.stderr) || `exit ${runResult.code}`;
    } catch (error) {
      return firstLine(String(error));
    }
  }

  // The user cannot remove the folder itself from a parent that root owns. This removes it only if it is empty.
  private async removeEmptyFolder(target: string, rmError: string): Promise<void> {
    await rmdir(target).catch((caught: unknown) => {
      const errnoException = caught as NodeJS.ErrnoException;
      if (errnoException.code === "ENOENT") return;

      if (errnoException.code === "ENOTEMPTY" || errnoException.code === "EEXIST") {
        console.error(`cleanup of failed clone ${target} left files: ${rmError || "folder not empty"}`);
        return;
      }

      console.error(`cleanup of failed clone ${target}: ${errnoException.code ?? errnoException.message}`);
    });
  }
}
