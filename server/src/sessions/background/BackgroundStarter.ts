import type { LiveProcess } from "../live";
import { hasJob, parseBackgrounded, resumeArgs } from "./resume";
import type { BackgroundDeps, BackgroundResult } from "./start";
import { STOP_FAILURES, shortId, stopLive } from "./stop";

const COMMAND_TIMEOUT_MS = 10_000;
const RESUME_TIMEOUT_MS = 45_000;

type Failure = Extract<BackgroundResult, { ok: false }>;

const fail = (status: Failure["status"], error: string): Failure => ({ ok: false, status, error });

/**
 * The steps that put a session back in the background, once the session lock is held: check the live process, trust the
 * folder, stop the process if allowed, remove an old job, make sure the daemon is there and resume. A step that does not
 * pass gives the failure, and the later steps do not run.
 */
export class BackgroundStarter {
  private readonly short: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: BackgroundDeps) {
    this.short = shortId(deps.sessionId);
    // Raw timer: the default one-shot sleep between two tries. Tests give their own.
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async start(): Promise<BackgroundResult> {
    const live = await this.deps.findProcess();
    const refusal =
      this.refuseLive(live) ??
      (await this.trustFolder()) ??
      (await this.stopLiveProcess(live)) ??
      (await this.removeOldJob()) ??
      (await this.ensureDaemon());
    return refusal ?? this.resume();
  }

  /** A session that is already remote controlled, or runs and may not be restarted, is left alone. */
  private refuseLive(live: LiveProcess | undefined): Failure | undefined {
    if (live?.remoteControl) return fail(409, "This session is already remote controlled.");
    if (live && !this.deps.restart) return fail(409, "This session is running. Allow the restart to stop it first.");
    return undefined;
  }

  private async trustFolder(): Promise<Failure | undefined> {
    try {
      await this.deps.trust();
      return undefined;
    } catch {
      return fail(500, "The folder of the session could not be trusted.");
    }
  }

  private async stopLiveProcess(live: LiveProcess | undefined): Promise<Failure | undefined> {
    if (!live) return undefined;
    const outcome = await stopLive(live, { ...this.deps, sleep: this.sleep });
    return outcome === "stopped" ? undefined : fail(STOP_FAILURES[outcome].status, STOP_FAILURES[outcome].error);
  }

  /** Fail closed: without the job list, an old job could stay, and the resume would then start a lasting copy. */
  private async removeOldJob(): Promise<Failure | undefined> {
    const agents = await this.command(["agents", "--json", "--all"]);
    if (agents.failed) return fail(502, "Claude Code could not list the background jobs.");
    if (!hasJob(agents.stdout, this.deps.sessionId)) return undefined;
    return (await this.command(["rm", this.short])).failed
      ? fail(502, "Claude Code could not remove the old background job.")
      : undefined;
  }

  private async ensureDaemon(): Promise<Failure | undefined> {
    if (!this.deps.ensureDaemon) return undefined;
    const daemon = await this.deps.ensureDaemon();
    return daemon.ok ? undefined : fail(daemon.status, daemon.error);
  }

  private async resume(): Promise<BackgroundResult> {
    const { deps } = this;
    const resumed = await deps.run(resumeArgs(deps.sessionId), { cwd: deps.cwd, timeoutMs: RESUME_TIMEOUT_MS });
    const parsed = parseBackgrounded(resumed.stdout, deps.sessionId, deps.ownDaemonFails);
    return parsed.ok ? { ok: true, short: this.short } : fail(502, parsed.error);
  }

  private async command(args: string[]) {
    const result = await this.deps.run(args, { cwd: this.deps.cwd, timeoutMs: COMMAND_TIMEOUT_MS });
    return { ...result, failed: result.code !== 0 || result.timedOut === true };
  }
}
