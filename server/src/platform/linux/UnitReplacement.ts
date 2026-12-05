import { PROBE_INTERVAL_MS, SETTLE_MS, settleReason, waitSettled } from "../../instances";
import type { InstanceSettings, ProbeResult } from "../../instances";
import { HttpError } from "../../shared/HttpError";
import type { RunResult } from "../../shared/runner";
import { unitName } from "./unit";

/** What a replacement needs from the node: systemctl, a safe file write, and one look at the unit. */
export interface UnitControl {
  systemctl(args: string[]): Promise<RunResult>;
  replaceFile(file: string, content: string): Promise<void>;
  probe(id: string): Promise<ProbeResult>;
  sleep: ((ms: number) => Promise<void>) | undefined;
}

/** The new unit text, the old text to go back to, and the settings that the instance had. */
export interface UnitChange {
  content: string;
  old: string;
  paused: boolean;
  previous: InstanceSettings;
}

interface SettingsFailure {
  code: "settings_refused" | "settings_failed";
  reason: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Puts new text in a unit file and makes systemd use it. When the unit does not settle, it puts the old text back and
 * restarts the unit with it. It throws an HttpError for every failure, and it gives nothing back when the change took.
 */
export class UnitReplacement {
  private readonly unit: string;

  constructor(
    private readonly control: UnitControl,
    private readonly id: string,
    private readonly file: string,
  ) {
    this.unit = unitName(this.id);
  }

  async replace(change: UnitChange): Promise<void> {
    await this.write(change.content);
    const failure = await this.apply(change.paused);
    if (failure) await this.undo(change, failure);
  }

  private async write(content: string): Promise<void> {
    try {
      await this.control.replaceFile(this.file, content);
    } catch (error) {
      throw new HttpError(500, `failed to write ${this.unit}: ${messageOf(error)}`);
    }
  }

  /** Reloads systemd and restarts the unit, unless it is paused, and waits until the unit settles. */
  private async apply(paused: boolean): Promise<SettingsFailure | undefined> {
    const reload = await this.control.systemctl(["daemon-reload"]);
    // A paused instance is not restarted. The new settings apply when the user resumes it.
    const result = reload.code === 0 && !paused ? await this.control.systemctl(["restart", this.unit]) : reload;

    if (result.code !== 0) {
      const what = reload.code !== 0 ? "daemon-reload failed" : `failed to restart ${this.unit}`;
      return { code: "settings_failed", reason: `${what}: ${result.stderr.trim()}` };
    }

    return paused ? undefined : this.settle();
  }

  private async settle(): Promise<SettingsFailure | undefined> {
    const settled = await waitSettled(() => this.control.probe(this.id), {
      timeoutMs: SETTLE_MS,
      intervalMs: PROBE_INTERVAL_MS,
      sleep: this.control.sleep,
    });
    if (settled === "ok") return undefined;
    return { code: settled === "refused" ? "settings_refused" : "settings_failed", reason: settleReason(settled) };
  }

  /** Puts the old bytes back, and restarts the unit with them. It always throws: 409 for the failure, or 500 when the undo fails too. */
  private async undo(change: UnitChange, failure: SettingsFailure): Promise<never> {
    const undoFailed = (why: string) =>
      new HttpError(500, `${failure.reason}. The undo also failed: ${why}`, { code: "undo_failed" });

    try {
      await this.control.replaceFile(this.file, change.old);
    } catch (error) {
      throw undoFailed(`failed to write ${this.unit}: ${messageOf(error)}`);
    }

    const reload = await this.control.systemctl(["daemon-reload"]);
    if (reload.code !== 0) throw undoFailed(`daemon-reload failed: ${reload.stderr.trim()}`);
    const restart = change.paused ? reload : await this.control.systemctl(["restart", this.unit]);
    if (restart.code !== 0) throw undoFailed(`failed to restart ${this.unit}: ${restart.stderr.trim()}`);
    throw new HttpError(409, failure.reason, { code: failure.code, settings: change.previous });
  }
}
