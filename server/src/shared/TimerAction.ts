import { Subscription } from "rxjs";
import type { SchedulerAction } from "rxjs";
import type { Timers } from "./timers";

export type TimerWork<T> = (this: SchedulerAction<T>, state?: T) => void;

// One scheduled piece of work. It is the Subscription that the scheduler returns and the action that the work gets
// as `this`. An unsubscribe clears the timer. A call of schedule() arms one new timer.
export class TimerAction<T> extends Subscription implements SchedulerAction<T> {
  private handle: unknown = undefined;
  private armed = false;

  constructor(
    private readonly timers: Timers,
    private readonly work: TimerWork<T>,
  ) {
    super(() => {
      this.disarm();
    });
  }

  schedule(state?: T, delay = 0): Subscription {
    if (this.closed) return this;
    this.disarm();
    this.armed = true;
    this.handle = this.timers.setTimeout(() => {
      this.armed = false;
      this.work.call(this, state);
    }, delay);
    return this;
  }

  private disarm(): void {
    if (!this.armed) return;
    this.armed = false;
    this.timers.clearTimeout(this.handle);
  }
}
