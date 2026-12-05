import { win32 } from "node:path";
import { sha256 } from "../../updates";
import type { ClientResult, UpdateReporter } from "../../updates";
import type { WinUpdateEnv } from "./update";
import { BY_HAND, CLIENT_PREFIX } from "./updatefiles";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Replaces one client copy with the new binary, in two renames like the service swap. Any refusal leaves the client as it was. */
export class WinClientUpdate {
  constructor(
    private readonly env: WinUpdateEnv,
    private readonly reporter: UpdateReporter,
  ) {}

  update(path: string, binary: Uint8Array): ClientResult {
    if (win32.basename(path).toLowerCase() !== `${CLIENT_PREFIX}.exe`)
      return this.fail(path, `${path} is not named ${CLIENT_PREFIX}.exe, so it is not touched`);

    try {
      return this.replace(path, binary);
    } catch (error) {
      return this.fail(path, message(error));
    }
  }

  private fail(path: string, why: string): ClientResult {
    try {
      this.env.remove(`${path}.new`);
    } catch {
      // the file stays, and the next update overwrites it
    }

    return { path, status: "failed", error: `${why}. ${BY_HAND}` };
  }

  private replace(path: string, binary: Uint8Array): ClientResult {
    const fresh = `${path}.new`;
    const prev = `${path}.prev`;

    if (sha256(this.env.readFile(path)) === sha256(binary)) {
      this.reporter.log(`${path} is up to date`);
      return { path, status: "up-to-date" };
    }

    const from = this.env.versionOf(path, CLIENT_PREFIX);
    this.clearBackup(prev);
    this.env.writeFile(fresh, binary);
    const to = this.env.versionOf(fresh, CLIENT_PREFIX);
    if (to === undefined) return this.fail(path, "the new client did not answer --version. Nothing was installed");
    this.reporter.log(`new client ${path} answers ${to}`);
    this.env.rename(path, prev);
    const swapProblem = this.swapIn(path, fresh, prev);
    if (swapProblem) return this.fail(path, swapProblem);
    this.reporter.log(`renamed the old client ${path} to ${win32.basename(path)}.prev`);
    return { path, status: "updated", ...(from !== undefined ? { from } : {}), to };
  }

  /**
   * An old backup is only removed for tidiness: a rename onto it works too. A running image cannot be deleted.
   */
  private clearBackup(prev: string): void {
    try {
      this.env.remove(prev);
    } catch {
      try {
        this.env.rename(prev, `${prev}.${this.env.now().getTime()}.old`);
      } catch {
        // the rename below replaces it
      }
    }
  }

  /** Moves the new file in. Gives the reason when that fails, after it has put the old file back when it could. */
  private swapIn(path: string, fresh: string, prev: string): string | undefined {
    try {
      this.env.rename(fresh, path);
      return undefined;
    } catch (error) {
      const restored = this.putBack(prev, path);
      return `installing the new client failed: ${message(error)}. ${restored ? "The previous client is in place" : `${prev} could not be put back`}`;
    }
  }

  private putBack(prev: string, path: string): boolean {
    try {
      this.env.rename(prev, path);
      return true;
    } catch {
      return false;
    }
  }
}
