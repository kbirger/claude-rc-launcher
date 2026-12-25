import { makeCtx } from "../../authentik";
import type { Ctx } from "../../authentik";
import type { AuthentikBlueprintSettings } from "../../config";
import type { BlueprintIo, ExpectFile } from "./authentikupdate";
import { ReadBack } from "./ReadBack";
import type { ReadBackProblem } from "./ReadBack";

const POLL_MS = 3000;
/** One poll never waits less than this for authentik, also at the end of the limit. */
const MIN_POLL_TIMEOUT_MS = 500;

/** What the read-back looks for, and for how long. */
export interface ReadBackRequest {
  settings: AuthentikBlueprintSettings;
  token: string;
  /** The hash that the instance must report as the last applied one. */
  hash: string;
  expect: ExpectFile;
  limitMs: number;
}

/** Why the wait ended without a match. `summary` is the reason with the time that the wait took. */
export interface PollFailure {
  cause: ReadBackProblem["cause"] | "no-answer";
  reason: string;
  summary: string;
}

/** The result of one poll. A final poll ends the wait: `failure` is undefined when authentik matches the release. */
type Poll = { final: true; failure: PollFailure | undefined } | { final: false };

/** A failure that no further poll can change. */
const finalFailure = (reason: string): Poll => ({
  final: true,
  failure: { cause: "differs", reason, summary: reason },
});

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One field of an error that is not known to have it, such as the `status` of an HTTP error. */
const fieldOf = (error: unknown, field: "status" | "name"): unknown =>
  typeof error === "object" && error !== null ? Reflect.get(error, field) : undefined;

/**
 * The read-back half of the blueprint step. It polls authentik with a view-only token, about every 3 seconds (less
 * often when authentik is slow), for at most `limitMs`, until the instance has applied the file, every field of
 * `expect` matches and the safety checks of the sudo flow pass. It writes nothing to authentik.
 */
export class BlueprintPoll {
  private last: Pick<PollFailure, "cause" | "reason"> = { cause: "no-answer", reason: "" };
  private viewerChecked = false;

  constructor(
    private readonly io: BlueprintIo,
    private readonly request: ReadBackRequest,
  ) {}

  /** Gives undefined when authentik matches the release, and the reason when it does not. */
  async run(): Promise<PollFailure | undefined> {
    const deadline = this.io.now() + this.request.limitMs;

    for (;;) {
      const poll = await this.pollOnce(deadline);
      if (poll.final) return poll.failure;
      if (this.io.now() >= deadline) break;
      await this.io.sleep(Math.min(POLL_MS, deadline - this.io.now()));
    }

    const seconds = Math.round(this.request.limitMs / 1000);
    const summary = `authentik does not match the release after ${seconds} seconds. ${this.last.reason}`;
    return { ...this.last, summary };
  }

  private async pollOnce(deadline: number): Promise<Poll> {
    const ctx = this.context(deadline);

    try {
      return await this.check(ctx);
    } catch (error) {
      return this.afterError(error);
    }
  }

  private context(deadline: number): Ctx {
    const signal = AbortSignal.timeout(Math.max(deadline - this.io.now(), MIN_POLL_TIMEOUT_MS));
    // Every call of this poll shares one signal, so a hung authentik cannot hold the update past the limit.
    const bounded = ((input: string | URL | Request, init?: RequestInit) =>
      this.io.fetch(input, { ...init, signal })) as typeof fetch;
    return makeCtx({
      url: this.request.settings.url,
      token: this.request.token,
      apply: false,
      fetch: bounded,
      log: () => {},
    });
  }

  private async check(ctx: Ctx): Promise<Poll> {
    if (!this.viewerChecked) {
      const viewer = await ReadBack.viewerProblem(ctx);
      if (viewer !== undefined) return finalFailure(viewer);
      this.viewerChecked = true;
    }

    const problem = await new ReadBack(ctx, this.request.hash, this.request.expect).problem();
    if (problem === undefined) return { final: true, failure: undefined };
    this.last = problem;
    return { final: false };
  }

  private afterError(error: unknown): Poll {
    // A refused token stays refused, so there is no use in polling for 90 seconds.
    const code = fieldOf(error, "status");

    if (code === 401 || code === 403) {
      return finalFailure(
        `the view token was refused (HTTP ${code}). Check the token in ${this.request.settings.tokenFile}: ${message(error)}`,
      );
    }

    // The last poll is cut short by the limit. Its timeout must not hide the problem that the earlier polls found.
    const name = fieldOf(error, "name");
    const cut = name === "TimeoutError" || name === "AbortError";
    if (!(cut && this.last.reason !== ""))
      this.last = { cause: "no-answer", reason: `authentik did not answer: ${message(error)}` };
    return { final: false };
  }
}
