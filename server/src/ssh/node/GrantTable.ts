/** Which instance may use a grant, and for which target. */
export interface GrantEntry {
  grantId: string;
  instanceId: string;
  targetId: string;
}

/**
 * The grants that the node holds, by instance and target. The agent of an instance looks here for a grant of its own
 * instance. A test grant and a maintenance grant have an instance id that no instance has, so no agent finds them.
 */
export class GrantTable {
  /** In the order in which the grants came. */
  private readonly entries = new Map<string, GrantEntry>();

  add({ grantId, instanceId, targetId }: GrantEntry): void {
    this.entries.set(grantId, { grantId, instanceId, targetId });
  }

  /** An unknown id is ignored. */
  remove(grantId: string): void {
    this.entries.delete(grantId);
  }

  /** The id of the newest grant of the instance for the target. */
  find(instanceId: string, targetId: string): string | undefined {
    return [...this.entries.values()].findLast(
      (entry) => entry.instanceId === instanceId && entry.targetId === targetId,
    )?.grantId;
  }

  clear(): void {
    this.entries.clear();
  }
}
