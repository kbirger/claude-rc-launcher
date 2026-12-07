import type { Instances } from "../instances";
import { HttpError } from "../shared/HttpError";
import { PathError } from "../shared/paths";
import type { Runner } from "../shared/runner";
import type { BackgroundResult, startBackground } from "./background/start";
import type { StopSessionResult, stopSession } from "./background/stop";
import type { BackgroundPlatform } from "./background/types";
import { findSessionProcess } from "./live";
import type { PinnedRoot } from "./PinnedRoot";
import { SESSION_ID } from "./transcript";

/** The instance folder and the home of its user, as `Instances.claudeHome` gives them. */
export type ClaudeHome = Awaited<ReturnType<NonNullable<Instances["claudeHome"]>>>;

export interface SessionBackgroundDeps {
  instances: Instances;
  /** The platform pieces of background sessions. Without it, the background routes answer 501. */
  platform?: BackgroundPlatform;
  /** The runner for the steps that every platform shares. */
  run: Runner;
  /** Replace the background start sequence (tests). Defaults to startBackground. */
  background?: typeof startBackground;
  /** Replace the background stop sequence (tests). Defaults to stopSession. */
  stop?: typeof stopSession;
  /** Where the one log line of a start or a stop goes (tests replace it). Defaults to console.log. */
  log?: (line: string) => void;
}

/** What a start or a stop gives: it worked, or it was refused with a status. */
type Outcome = { ok: true } | { ok: false; status: number };

const unavailable = () => new HttpError(501, "Background sessions are not available on this host.");

/**
 * Starts and stops the background session of a pinned session folder, with the pieces of the platform of the node. The
 * pieces are the Claude Code runner, the live process lookup, the checked signal stop and the lock key. 501 when this host
 * has no Claude Code program or no BackgroundPlatform that can run it.
 */
export class SessionBackground {
  constructor(private readonly deps: SessionBackgroundDeps) {}

  /** Resumes the session in the background with Remote Control. `restart` allows the stop of a live process first. */
  start(options: {
    target: ClaudeHome;
    pinned: PinnedRoot;
    instanceId: string;
    restart: boolean;
  }): Promise<BackgroundResult> {
    const { instances } = this.deps;
    const trustInstanceFolder = instances.trustInstanceFolder?.bind(instances);
    if (!options.target.claudeBin || !trustInstanceFolder) throw unavailable();
    const { target, pinned, instanceId } = options;

    return pinned.background(
      {
        ...this.pieces(target, pinned.session.id),
        restart: options.restart,
        trust: (real: string) => trustInstanceFolder(instanceId, real),
      },
      this.deps.background,
    );
  }

  /** Stops the live session. */
  stop(options: { target: ClaudeHome; pinned: PinnedRoot }): Promise<StopSessionResult> {
    const { run, findProcess, stopPid, lockKey } = this.pieces(options.target, options.pinned.session.id);
    return options.pinned.stop({ run, findProcess, stopPid, lockKey }, this.deps.stop);
  }

  /**
   * Runs `work` and writes one log line for every outcome: the status of the result, the status of a refusal that was
   * thrown, or 500. A bad session id is logged as "-". The error is thrown again.
   */
  async logged<Result extends Outcome>(kind: "background" | "stop", sessionId: string, work: () => Promise<Result>) {
    const log = (status: number) => {
      (this.deps.log ?? console.log)(
        `${kind} session=${SESSION_ID.test(sessionId) ? sessionId : "-"} status=${status}`,
      );
    };

    try {
      const result = await work();
      log(result.ok ? 200 : result.status);
      return result;
    } catch (error) {
      log(error instanceof HttpError || error instanceof PathError ? error.status : 500);
      throw error;
    }
  }

  /**
   * The pieces that the start and the stop share. They depend on the platform of the node. `ensureDaemon` is set on
   * Linux only.
   */
  private pieces(target: ClaudeHome, sessionId: string) {
    const { claudeBin } = target;
    if (!claudeBin) throw unavailable();
    const findProcess = () => findSessionProcess({ home: target.home, sessionId });
    const stillLive = async () => (await findProcess()) !== undefined;
    // Raw timer: a one-shot sleep between two checks of the process. No poll, so no stop().
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const lockKey = `${target.home}\u0000${sessionId}`;

    const pieces = this.deps.platform?.pieces(
      {
        home: target.home,
        claudeBin,
        ...(target.user ? { user: target.user } : {}),
        ...(target.identity ? { identity: target.identity } : {}),
      },
      this.deps.instances,
      { stillLive, sleep, run: this.deps.run },
    );
    if (!pieces) throw unavailable();
    return { ...pieces, findProcess, lockKey };
  }
}
