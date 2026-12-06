import { config } from "rxjs";

/**
 * Sends the error of an RxJS subscriber that throws to `log`. Without it, RxJS throws the error again on a timer, and the
 * process exits. Call it once, before anything subscribes.
 */
export function installRxErrorLog(log: (line: string) => void): void {
  config.onUnhandledError = (error: unknown) => {
    log(`rx subscriber failed: ${error instanceof Error ? error.message : String(error)}`);
  };
}
