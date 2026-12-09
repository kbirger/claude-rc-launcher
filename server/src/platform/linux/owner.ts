import type { Config } from "../../config";
import type { DirOwner } from "../../instances";
import type { Runner } from "../../shared/runner";

/** What the owner lookup needs from the machine: whether the process is root, and a runner for `id`. */
export interface OwnerLookup {
  isRoot: () => boolean;
  run: Runner;
}

/** Folders created via the UI must be owned by the service user when we run as root for another user. */
export async function resolveDirOwner(cfg: Config, { isRoot, run }: OwnerLookup): Promise<DirOwner | undefined> {
  if (!isRoot() || cfg.serviceUser === "root") return undefined;

  const num = async (flag: "-u" | "-g") => {
    const runResult = await run("id", [flag, cfg.serviceUser]);
    const number = Number(runResult.stdout.trim());

    if (runResult.code !== 0 || !Number.isInteger(number) || number < 0) {
      throw new Error(
        `cannot resolve instance.service_user "${cfg.serviceUser}" (id ${flag}): ${runResult.stderr.trim() || runResult.stdout.trim()}`,
      );
    }

    return number;
  };

  return { uid: await num("-u"), gid: await num("-g") };
}
