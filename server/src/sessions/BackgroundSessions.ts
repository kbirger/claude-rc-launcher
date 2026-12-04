import type { Instance, Instances } from "../instances";
import { backgroundPids } from "./backgroundpids";

/** The background session processes of the instances of one host. */
export class BackgroundSessions {
  constructor(
    private readonly instances: Instances,
    private readonly lookup: typeof backgroundPids = backgroundPids,
  ) {}

  /** By instance id. An instance with no readable home has none. */
  async find(list: Instance[]) {
    const targets = await Promise.all(
      list.map(async (item) => {
        const found = await this.instances.claudeHome?.(item.id).catch(() => undefined);
        return found ? [{ id: item.id, path: found.path, home: found.home }] : [];
      }),
    );
    return this.lookup(targets.flat());
  }
}
