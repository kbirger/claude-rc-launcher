import { NodeUpdateTracker } from "./NodeUpdateTracker";
import type { TrackerOptions } from "./NodeUpdateTracker";
import type { UpdateReport } from "./updater";

export { UNKNOWN_REASON } from "./NodeUpdateTracker";

export interface UpdateTracker {
  /** Writes a `running` entry unless a recent one of that host still runs; true when it wrote. */
  begin(host: string, startedBy: string, from: string): Promise<boolean>;
  finish(host: string, report: UpdateReport | { status: "failed"; error: string }): Promise<void>;
}

/**
 * Writes the result of each update into the record. A restart of a node is settled in the background by asking
 * the node for its version; a restart of the hub itself is settled by `reconcileHub` in the next process.
 */
export function createUpdateTracker(options: TrackerOptions): UpdateTracker {
  return new NodeUpdateTracker(options);
}
