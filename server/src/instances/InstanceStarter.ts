import { HttpError } from "../shared/HttpError";
import { within } from "../shared/paths";
import type { Cloner } from "./cloner";
import { resolveChecked } from "./folders";
import type { parseStartRequest } from "./requests";
import type { Instances } from "./types";

type StartRequest = ReturnType<typeof parseStartRequest>;

/** Starts an instance for a request of a user. It refuses a folder where a clone still runs. */
export class InstanceStarter {
  constructor(private readonly options: { instances: Instances; roots: string[]; cloner?: Cloner | undefined }) {}

  async start(request: StartRequest): ReturnType<Instances["start"]> {
    await this.refuseBusyFolder(request.path);
    const { createSession, spawnMode, sshRequests, sudoRequests, ...rest } = request;

    const settings = {
      ...(createSession === undefined ? {} : { createSession }),
      ...(spawnMode === undefined ? {} : { spawnMode }),
      ...(sshRequests === undefined ? {} : { sshRequests }),
      ...(sudoRequests === undefined ? {} : { sudoRequests }),
    };
    return this.options.instances.start({ ...rest, ...(Object.keys(settings).length > 0 ? { settings } : {}) });
  }

  /** A folder that git still writes to is not ready, and a failed clone removes it. This check comes before trust. */
  private async refuseBusyFolder(folder: string): Promise<void> {
    const busy = this.options.cloner?.activeClones() ?? [];
    if (busy.length > 0) await this.refuseInside(folder, busy);
  }

  private async refuseInside(folder: string, busy: string[]): Promise<void> {
    // Resolved as `start` resolves it. A path that does not resolve goes on to `start`, which gives its own error.
    const real = await resolveChecked(folder, this.options.roots).catch(() => undefined);

    if (real !== undefined && busy.some((item) => within(real, item)))
      throw new HttpError(409, "a clone is still running in that folder");
  }
}
