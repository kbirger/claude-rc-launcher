import { cutLine } from "./UpdateLog";
import type { AuthentikCheck, UpdateHooks } from "./updater";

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

  authentikCheck(result: AuthentikCheck): void {
    try {
      this.hooks.onAuthentikCheck?.(result);
    } catch {
      // a hook must never change the outcome of a check
    }
  }

  /** One line, cut at 500 characters. */
  log(line: string): void {
    try {
      this.hooks.onLog?.(cutLine(line));
    } catch {
      // a hook must never change the outcome of an update
    }
  }
}
