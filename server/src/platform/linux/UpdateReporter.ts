import type { UpdateHooks } from "../../updates";

const MAX_LINE = 500;

/** Passes the steps and the lines of an update to the hooks. A hook must never change the outcome of an update. */
export class UpdateReporter {
  constructor(private readonly hooks: UpdateHooks) {}

  step(options: Parameters<NonNullable<UpdateHooks["onStep"]>>[0]): void {
    try {
      this.hooks.onStep?.(options);
    } catch {
      // a hook must never change the outcome of an update
    }
  }

  log(line: string): void {
    try {
      this.hooks.onLog?.(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 3)}...` : line);
    } catch {
      // a hook must never change the outcome of an update
    }
  }
}
