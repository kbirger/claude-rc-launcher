import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AuthentikBlueprintSettings } from "../../config";
import { isObject } from "../../shared/requests";
import { systemTimers } from "../../shared/timers";
import { CURRENT_CHECK } from "../../updates";
import type { AuthentikCheck } from "../../updates";
import { REPAIR } from "./authentikupdate";
import type { Blueprint, BlueprintIo, ExpectFile } from "./authentikupdate";
import { BlueprintPoll } from "./BlueprintPoll";
import type { PollFailure } from "./BlueprintPoll";
import { BLUEPRINT_FILE, BLUEPRINT_PREV, BlueprintFailure, blueprintHash, BlueprintWriter } from "./BlueprintWriter";

/** Keeps the checks over the restart that ends most updates. Only root can write its folder. */
export const RECHECK_FILE = path.join(path.dirname(BLUEPRINT_PREV), "recheck.json");

const INTERVAL_MS = 5 * 60_000;
/** Authentik looks for new blueprint files every hour, also when its file watcher has stopped. */
const WINDOW_MS = 2 * 60 * 60_000;
/** One check polls for this long, so that a short hiccup of authentik does not decide it. */
const READ_MS = 10_000;

/** A command-line update does not write the file, so authentik cannot catch up by itself. */
const OTHER_FILE =
  "the blueprint file is not the one of this version, because the last update did not write it. Update this machine through the hub to write it";

interface PendingCheck {
  id: string;
  hash: string;
  expect: ExpectFile;
  /** The end of the window, in milliseconds since the epoch. */
  until: number;
}

/** What the file holds: checks that go on, or their result, for a hub that was away when it came. */
type Stored = { pending: PendingCheck } | { result: AuthentikCheck; version?: string };

export interface BlueprintRecheckDeps {
  io: BlueprintIo;
  settings: AuthentikBlueprintSettings;
  report(result: AuthentikCheck): void;
  /** The version of this process. */
  version: string;
  /** Downloads the blueprint of that version. Missing for a build that has no release. */
  runningBlueprint?: () => Promise<Blueprint>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Only this class writes the file, in a folder of root, so a check of the outer shape is enough. */
const isStored = (value: unknown): value is Stored =>
  isObject(value) && (isObject(value.pending) || isObject(value.result));

/**
 * Goes on reading authentik after an update whose read-back ended before authentik applied the blueprint. It reads every
 * 5 minutes for up to 2 hours, and reports one result: authentik matches the release, or an error. It reads only, like the
 * read-back of the update. The next update cancels it.
 *
 * It also reads authentik once after a start with a version that has no result yet. `claude-rc node update` replaces the
 * binary without the blueprint step and without the hub, so the warning of an earlier update would stay for good.
 */
export class BlueprintRecheck {
  /** Changes when the checks are cancelled, stopped or replaced. A check of an older turn drops its answer. */
  private turn = 0;
  private timer: unknown;

  constructor(private readonly deps: BlueprintRecheckDeps) {}

  private get io(): BlueprintIo {
    return this.deps.io;
  }

  private get timers() {
    return this.io.timers ?? systemTimers;
  }

  /** Starts the checks and gives their id. Undefined when they cannot be kept over a restart. */
  begin(file: { hash: string; expect: ExpectFile }): string | undefined {
    const pending: PendingCheck = { id: randomUUID(), ...file, until: this.io.now() + WINDOW_MS };

    try {
      this.save({ pending });
    } catch (error) {
      console.error(`cannot keep the authentik checks: ${message(error)}`);
      return undefined;
    }

    this.arm(pending, INTERVAL_MS);
    return pending.id;
  }

  /** Goes on with the checks of the process before. A result is reported again, because the hub can have missed it. */
  start(): void {
    const stored = this.load();

    if (stored && "pending" in stored) {
      this.arm(stored.pending, this.io.now() >= stored.pending.until ? 0 : INTERVAL_MS);
      return;
    }

    if (stored) this.deps.report(stored.result);
    if (stored?.version !== this.deps.version) this.checkRunningLater();
  }

  private checkRunningLater(): void {
    const { runningBlueprint } = this.deps;
    if (!runningBlueprint) return;
    // The wait lets the hub write the result of the update that restarted this process first.
    this.later(INTERVAL_MS, (turn) => this.checkRunning(runningBlueprint, turn));
  }

  /** Ends the checks of this process. The next process goes on with them. */
  stop(): void {
    this.turn++;
    this.timers.clearTimeout(this.timer);
  }

  /** Ends the checks for good. */
  cancel(): void {
    this.stop();

    try {
      this.io.remove(RECHECK_FILE);
    } catch (error) {
      console.error(`cannot remove ${RECHECK_FILE}: ${message(error)}`);
    }
  }

  private arm(pending: PendingCheck, delayMs: number): void {
    this.later(delayMs, (turn) => this.check(pending, turn));
  }

  private later(delayMs: number, work: (turn: number) => Promise<void>): void {
    this.stop();
    const { turn } = this;
    this.timer = this.timers.setTimeout(() => {
      void work(turn);
    }, delayMs);
  }

  /** The check after a start with another version. When the release cannot be downloaded, the next start tries again. */
  private async checkRunning(runningBlueprint: () => Promise<Blueprint>, turn: number): Promise<void> {
    let blueprint: Blueprint;

    try {
      blueprint = await runningBlueprint();
    } catch (error) {
      console.error(`cannot check authentik after the start: ${message(error)}`);
      return;
    }

    if (turn !== this.turn) return;
    const hash = blueprintHash(blueprint.yaml);

    if (this.folderHash() !== hash) {
      this.finish({ id: CURRENT_CHECK, error: OTHER_FILE });
      return;
    }

    await this.check({ id: CURRENT_CHECK, hash, expect: blueprint.expect, until: this.io.now() + WINDOW_MS }, turn);
  }

  /** The hash of the file in the blueprint folder, or undefined when it cannot be read. */
  private folderHash(): string | undefined {
    try {
      return blueprintHash(this.io.readFile(path.join(this.deps.settings.folder, BLUEPRINT_FILE)));
    } catch {
      return undefined;
    }
  }

  private async check(pending: PendingCheck, turn: number): Promise<void> {
    const failure = await this.readBack(pending);
    if (turn !== this.turn) return;

    if (failure !== undefined && failure.cause !== "differs" && this.io.now() < pending.until) {
      this.arm(pending, INTERVAL_MS);
      return;
    }

    this.finish({ id: pending.id, ...(failure === undefined ? {} : { error: errorOf(failure) }) });
  }

  private async readBack({ hash, expect }: PendingCheck): Promise<Pick<PollFailure, "cause" | "reason"> | undefined> {
    const { io, settings } = this.deps;

    try {
      const token = BlueprintWriter.readToken(io, settings);
      return await new BlueprintPoll(io, { settings, token, hash, expect, limitMs: READ_MS }).run();
    } catch (error) {
      if (!(error instanceof BlueprintFailure)) console.error(`the authentik check failed: ${message(error)}`);
      return { cause: "differs", reason: message(error) };
    }
  }

  private finish(result: AuthentikCheck): void {
    if (result.error === undefined) console.log("authentik applied the blueprint and matches the release");
    else console.error(`authentik: ${result.error}`);

    try {
      this.save({ result, version: this.deps.version });
    } catch (error) {
      console.error(`cannot keep the result of the authentik checks: ${message(error)}`);
    }

    this.deps.report(result);
  }

  private save(stored: Stored): void {
    const temporary = `${RECHECK_FILE}.tmp`;
    this.io.mkdirp(path.dirname(RECHECK_FILE));
    this.io.writeFile(temporary, new TextEncoder().encode(JSON.stringify(stored)), 0o600);
    this.io.rename(temporary, RECHECK_FILE);
  }

  private load(): Stored | undefined {
    try {
      if (!this.io.exists(RECHECK_FILE)) return undefined;
      const parsed: unknown = JSON.parse(new TextDecoder().decode(this.io.readFile(RECHECK_FILE)));
      return isStored(parsed) ? parsed : undefined;
    } catch (error) {
      console.error(`cannot read ${RECHECK_FILE}: ${message(error)}`);
      return undefined;
    }
  }
}

/** The warning of the update entry. Only a window that ended needs the advice about the worker. */
function errorOf({ cause, reason }: Pick<PollFailure, "cause" | "reason">): string {
  if (cause === "differs") return `${reason}. ${REPAIR}`;
  return `authentik did not apply the blueprint within 2 hours. ${reason}. Restart the authentik worker, because its blueprint file watcher can have stopped. If that does not help, ${REPAIR}`;
}
