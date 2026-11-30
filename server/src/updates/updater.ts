import type { UpdateReport } from "./serviceupdate";

/** Updates this machine. One instance per process: it holds the lock that refuses a second run. */
export interface Updater {
  run(release?: string): Promise<UpdateReport>;
}
