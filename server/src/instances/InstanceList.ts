import { listWithMemory } from "./memorylist";
import type { BackgroundLookup } from "./memorylist";
import type { Instance, Instances } from "./types";

/** The instance list of one host, as a client reads it: with memory, and with the time of the read. */
export class InstanceList {
  constructor(
    private readonly instances: Instances,
    private readonly background: BackgroundLookup,
    private readonly now: () => number = Date.now,
  ) {}

  /** `readAt` is the start of the read, by the clock of this node: the web drops a pushed list that is older. */
  async read(): Promise<{ readAt: string; instances: Instance[] }> {
    const readAt = new Date(this.now()).toISOString();
    return { readAt, instances: await listWithMemory(this.instances, this.background) };
  }
}
