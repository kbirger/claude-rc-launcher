import path from "node:path";
import { CLIENT, installWithBackup, restorePrevious, sha256 } from "../../updates";
import type { ClientResult } from "../../updates";
import { binaryVersion } from "./installedservice";
import type { UpdateEnv } from "./update";
import type { UpdateReporter } from "./UpdateReporter";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Replaces one client copy with the new binary, and puts the old file back when the new one does not answer. */
export class ClientUpdate {
  constructor(
    private readonly env: UpdateEnv,
    private readonly reporter: UpdateReporter,
  ) {}

  update(item: string, binary: Uint8Array): ClientResult {
    try {
      return this.replace(item, binary);
    } catch (error) {
      return { path: item, status: "failed", error: message(error) };
    }
  }

  private replace(item: string, binary: Uint8Array): ClientResult {
    if (sha256(this.env.readFile(item)) === sha256(binary)) {
      this.reporter.log(`${item} is up to date`);
      return { path: item, status: "up-to-date" };
    }

    const from = binaryVersion(this.env, item, CLIENT);
    installWithBackup(this.env, item, binary);
    this.reporter.log(`renamed the old client ${item} to ${path.basename(item)}.prev`);
    const to = binaryVersion(this.env, item, CLIENT);
    if (to === undefined) return this.restore(item);
    this.reporter.log(`new client ${item} answers ${to}`);
    return { path: item, status: "updated", ...(from !== undefined ? { from } : {}), to };
  }

  private restore(item: string): ClientResult {
    const restored = restorePrevious(this.env, item);
    return {
      path: item,
      status: "failed",
      error: restored
        ? "the new file did not answer --version. The previous file was restored"
        : `the new file did not answer --version and ${item}.prev could not be restored`,
    };
  }
}
