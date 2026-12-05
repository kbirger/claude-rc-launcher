import { asUser } from "../shared/asuser";
import type { Identity } from "../shared/asuser";
import { HttpError } from "../shared/HttpError";
import type { Runner } from "../shared/runner";
import { firstLine, missingTool } from "./commandtext";

const GH_TIMEOUT_MS = 60 * 1000;
/** The whole repo list must answer before the hub gives up on the request (120 s). */
const REPO_LIST_DEADLINE_MS = 100 * 1000;

/** The output of a `gh` run, or the error that says why it failed. */
function ghOutput(cmd: string, runResult: { code: number; stdout: string; stderr: string }): string {
  if (runResult.code === 127) throw new HttpError(500, `${missingTool(cmd, runResult.stderr, "gh")} is not installed`);

  if (runResult.code === 4 || runResult.stderr.includes("gh auth login")) {
    throw new HttpError(409, "GitHub login required", { code: "github-login-required" });
  }

  if (runResult.code !== 0)
    throw new HttpError(502, `gh failed: ${firstLine(runResult.stderr) || `exit ${runResult.code}`}`);
  return runResult.stdout;
}

/** Runs `gh` as one identity and refuses to start a call after the deadline of the whole list. */
export class DeadlineGh {
  private readonly deadline: number;
  private cutShort = false;

  constructor(
    private readonly run: Runner,
    private readonly now: () => number,
    private readonly identity: Identity,
  ) {
    this.deadline = now() + REPO_LIST_DEADLINE_MS;
  }

  /** True when a call was cut short by the deadline: the list is not complete. */
  get expired(): boolean {
    return this.cutShort;
  }

  async call(args: string[]): Promise<string> {
    const left = this.deadline - this.now();

    if (left <= 0) {
      this.cutShort = true;
      throw new HttpError(504, "gh timed out");
    }

    const harness = asUser(this.identity, "gh", args);
    const runResult = await this.run(harness.cmd, harness.args, {
      env: harness.env,
      timeoutMs: Math.min(GH_TIMEOUT_MS, left),
    });

    if (runResult.timedOut) {
      // A call cut short by the deadline, not by its own 60 s limit, also ends the whole list.
      if (left < GH_TIMEOUT_MS) this.cutShort = true;
      throw new HttpError(504, "gh timed out");
    }

    return ghOutput(harness.cmd, runResult);
  }
}
