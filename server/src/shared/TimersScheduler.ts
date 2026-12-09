import type { SchedulerLike, Subscription } from "rxjs";
import { TimerAction } from "./TimerAction";
import type { TimerWork } from "./TimerAction";
import { systemTimers } from "./timers";
import type { Timers } from "./timers";

// An RxJS scheduler over the Timers interface. Tests give it fake timers, so RxJS time runs on the fake clock.
export class TimersScheduler implements SchedulerLike {
  constructor(
    private readonly timers: Timers,
    private readonly clock: () => number = Date.now,
  ) {}

  now(): number {
    return this.clock();
  }

  schedule<T>(work: TimerWork<T>, delay = 0, state?: T): Subscription {
    return new TimerAction<T>(this.timers, work).schedule(state, delay);
  }
}

export const systemScheduler = new TimersScheduler(systemTimers);
