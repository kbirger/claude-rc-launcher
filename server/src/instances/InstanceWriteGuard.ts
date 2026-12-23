import type { RunAsCheck } from "./RunAsPolicy";
import type { Instances } from "./types";

/**
 * Refuses a write to an existing instance whose account the request in progress may not run as. Without it, a caller
 * past the ceiling could still drive a session that was started before the ceiling was set, for example as root.
 * Reads stay allowed.
 */
export class InstanceWriteGuard {
  constructor(
    private readonly instances: Pick<Instances, "list">,
    private readonly runAs: RunAsCheck,
    private readonly serviceUser: string,
  ) {}

  /** Throws a 403 when the instance exists and runs as an account outside the policy. An unknown id passes: its route answers 404. */
  async checkWrite(id: string): Promise<void> {
    const instance = (await this.instances.list()).find((entry) => entry.id === id);
    if (instance) this.runAs.check(instance.user ?? this.serviceUser);
  }
}
