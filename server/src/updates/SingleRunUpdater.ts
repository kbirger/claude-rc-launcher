import type { Part } from "../shared/Lifecycle";
import { RELEASE_TAG_RE } from "./release";
import { UpdateRefused } from "./updater";
import type { UpdateHooks, Updater, UpdateReport } from "./updater";
import { UpdateReporter } from "./UpdateReporter";

/** The parts of an update that differ by platform. */
export interface SingleRunUpdaterOptions {
  hooks?: UpdateHooks;
  background?: Part | undefined;
  /** Throws UpdateRefused when this process is not the installed service. */
  refuseUnlessInstalled(): void;
  /** Does one update. */
  execute(reporter: UpdateReporter, release: string | undefined): Promise<UpdateReport>;
}

/**
 * Runs one update at a time. Throws UpdateRefused for a request it does not take. Every other failure is reported to
 * the hooks as a failed step, and thrown again.
 */
export class SingleRunUpdater implements Updater {
  readonly background: Part | undefined;
  private readonly reporter: UpdateReporter;
  private busy = false;

  constructor(private readonly options: SingleRunUpdaterOptions) {
    this.background = options.background;
    this.reporter = new UpdateReporter(options.hooks ?? {});
  }

  async run(release?: string): Promise<UpdateReport> {
    if (release !== undefined && !RELEASE_TAG_RE.test(release))
      throw new UpdateRefused(400, "release must be a version tag such as v1.2.3");
    if (this.busy) throw new UpdateRefused(409, "another update is running on this machine");
    this.busy = true;
    let keepLock = false;

    try {
      this.options.refuseUnlessInstalled();
      const report = await this.reported(release);
      // The service restarts soon. A second run before that would overwrite the .prev backup with the new binary.
      keepLock = report.status === "restarting";
      return report;
    } finally {
      if (!keepLock) this.busy = false;
    }
  }

  private async reported(release: string | undefined): Promise<UpdateReport> {
    try {
      return await this.options.execute(this.reporter, release);
    } catch (error) {
      if (!(error instanceof UpdateRefused)) {
        const detail = error instanceof Error ? error.message : String(error);
        this.reporter.step({ step: "failed", detail });
        this.reporter.log(detail);
      }

      throw error;
    }
  }
}
