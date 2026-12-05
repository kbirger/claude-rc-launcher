import type { Presence } from "../shared/presence";
import type { StepName } from "../updates";
import type { NodeClock } from "./NodeClock";
import type { PresenceDetail } from "./PresenceBoard";

const RESTART_WINDOW_MS = 90_000;
const OFFLINE_CLASSES = new Set(["unreachable", "timeout"]);
const HARD_CLASSES = new Set(["rejected our credentials", "certificate mismatch"]);

export interface PresenceChange {
  status: Presence["status"];
  detail: PresenceDetail;
}

/** The presence for a failure class, once the restart window does not apply. */
function settledPresence(failureClass: string | undefined): PresenceChange {
  if (failureClass === undefined || OFFLINE_CLASSES.has(failureClass)) {
    return { status: "offline", detail: failureClass ? { reason: failureClass } : {} };
  }

  return { status: "error", detail: { reason: failureClass } };
}

/**
 * After a `restarting` step, a node that is gone counts as `restarting` for 90 seconds. This class keeps the last step,
 * the end of that window and the class of the last failure, and says which presence a drop gives.
 */
export class RestartWindow {
  private lastStep: StepName | undefined;
  private deadline: number | undefined;
  private lastClass: string | undefined;

  constructor(private readonly clock: NodeClock) {}

  /** A snapshot ends the window and tells the step of the update that runs now. */
  noteSnapshot(step: StepName | undefined): void {
    this.deadline = undefined;
    this.lastStep = step;
  }

  noteStep(step: StepName): void {
    this.lastStep = step;
  }

  /** The presence after a drop, given the class of the failure (`undefined` for a clean close). */
  presenceAfterDrop(failureClass: string | undefined): PresenceChange {
    this.lastClass = failureClass;
    if (this.holdsRestarting(failureClass)) return { status: "restarting", detail: {} };
    return settledPresence(failureClass);
  }

  /** The window is over. `restarting` becomes `offline`, with a reason only for a class that means offline. */
  end(): PresenceDetail {
    this.lastStep = undefined;
    this.deadline = undefined;
    const reason = this.lastClass;
    return reason !== undefined && OFFLINE_CLASSES.has(reason) ? { reason } : {};
  }

  /** The time that is left in an open window, or `undefined` when no window is open. */
  remainingMs(): number | undefined {
    if (this.deadline === undefined) return undefined;
    return Math.max(this.deadline - this.clock.nowMs(), 0);
  }

  private holdsRestarting(failureClass: string | undefined): boolean {
    if (this.lastStep !== "restarting") return false;
    if (failureClass && HARD_CLASSES.has(failureClass)) return false;
    this.deadline ??= this.clock.nowMs() + RESTART_WINDOW_MS;
    return this.clock.nowMs() < this.deadline;
  }
}
