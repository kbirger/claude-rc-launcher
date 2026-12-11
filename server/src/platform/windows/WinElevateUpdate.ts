import { sha256 } from "../../updates";
import type { ComponentResult } from "../../updates";
import type { WinUpdateEnv } from "./update";
import { BY_HAND_HELPER } from "./updatefiles";

/** The elevate service as the update sees it. The real one asks the Windows service manager (WinElevateService). */
export interface ElevateServiceControl {
  /** The program of the installed service, or undefined when the service is not installed. */
  helperPath(): Promise<string | undefined>;
  /** Stops the service and waits until it is stopped. Throws with the reason. */
  stop(): Promise<void>;
  /** Starts the service and waits until it runs. Throws with the reason. */
  start(): Promise<void>;
  /** The version that `<helper> version` prints, or undefined when it does not answer. */
  version(path: string): Promise<string | undefined>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Ends the helper update with a failed result. Its text is complete; the by-hand text is added once. */
class HelperFailure extends Error {}

type FileEnv = Pick<WinUpdateEnv, "readFile" | "writeFile" | "rename" | "remove">;

/**
 * Replaces the program of the elevate service: stop, two renames, start. The service never stays stopped: when the new
 * helper does not start, the old one goes back and starts again. A failure leaves the old helper and says to run
 * install.ps1 -Sudo by hand.
 */
export class WinElevateUpdate {
  private readonly fresh: string;
  private readonly prev: string;

  constructor(
    private readonly env: FileEnv,
    private readonly control: ElevateServiceControl,
    private readonly path: string,
    private readonly log: (line: string) => void,
  ) {
    this.fresh = `${path}.new`;
    this.prev = `${path}.prev`;
  }

  async update(binary: Uint8Array): Promise<ComponentResult> {
    if (sha256(this.env.readFile(this.path)) === sha256(binary)) {
      this.log("the sudo helper is up to date");
      return { status: "up-to-date" };
    }

    const from = await this.control.version(this.path);

    try {
      const to = await this.replace(binary);
      return { status: "updated", ...(from === undefined ? {} : { from }), to };
    } catch (error) {
      if (!(error instanceof HelperFailure)) throw error;
      return {
        status: "failed",
        ...(from === undefined ? {} : { from }),
        error: `${error.message}. ${BY_HAND_HELPER}`,
      };
    }
  }

  /** Puts the new helper in place and starts it. Returns the version of the new helper. */
  private async replace(binary: Uint8Array): Promise<string> {
    const to = await this.writeFresh(binary);
    await this.stopService();
    await this.swapIn();
    await this.startNew();
    this.log(`the sudo helper ${to} runs; the old one is ${this.prev}`);
    return to;
  }

  /** Writes `<helper>.new` and asks its version. Nothing is stopped yet, so a failure changes nothing. */
  private async writeFresh(binary: Uint8Array): Promise<string> {
    try {
      this.env.writeFile(this.fresh, binary);
    } catch (error) {
      this.removeFresh();
      throw new HelperFailure(`cannot write ${this.fresh}: ${message(error)}`);
    }

    const to = await this.control.version(this.fresh);
    if (to !== undefined) return to;
    this.removeFresh();
    throw new HelperFailure("the new helper did not answer version. Nothing was installed");
  }

  private async stopService(): Promise<void> {
    try {
      await this.control.stop();
    } catch (error) {
      this.removeFresh();
      const running = await this.startQuietly();
      throw new HelperFailure(`cannot stop the elevate service: ${message(error)}. ${running}`);
    }
  }

  /** The two renames. The service is stopped here, so each failure starts the old helper again. */
  private async swapIn(): Promise<void> {
    this.removeQuietly(this.prev);

    try {
      this.env.rename(this.path, this.prev);
    } catch (error) {
      this.removeFresh();
      throw new HelperFailure(`cannot move the old helper aside: ${message(error)}. ${await this.startQuietly()}`);
    }

    try {
      this.env.rename(this.fresh, this.path);
    } catch (error) {
      this.removeFresh();
      throw new HelperFailure(`cannot put the new helper in place: ${message(error)}. ${await this.restoreAndStart()}`);
    }
  }

  private async startNew(): Promise<void> {
    try {
      await this.control.start();
    } catch (error) {
      // A service that hangs in START_PENDING still holds the new file, so it is stopped before the rename.
      await this.stopQuietly();
      throw new HelperFailure(`the new helper did not start: ${message(error)}. ${await this.restoreAndStart()}`);
    }
  }

  private async stopQuietly(): Promise<void> {
    try {
      await this.control.stop();
    } catch {
      // the service may not run at all; the rename after this tells whether the file is free
    }
  }

  /** Puts `<helper>.prev` back and starts it. Returns the sentence for the report. */
  private async restoreAndStart(): Promise<string> {
    try {
      this.env.rename(this.prev, this.path);
    } catch (error) {
      return `${this.prev} could not be put back (${message(error)}), and the elevate service is stopped`;
    }

    return this.startQuietly();
  }

  /** Starts the service with the helper that is in place. Returns the sentence for the report. */
  private async startQuietly(): Promise<string> {
    try {
      await this.control.start();
      return "The previous helper runs again";
    } catch (error) {
      return `The elevate service did not start again: ${message(error)}`;
    }
  }

  private removeFresh(): void {
    this.removeQuietly(this.fresh);
  }

  private removeQuietly(path: string): void {
    try {
      this.env.remove(path);
    } catch {
      // a file that stays is overwritten by the next update
    }
  }
}
