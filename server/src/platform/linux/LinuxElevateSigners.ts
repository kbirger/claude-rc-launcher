import type { Runner } from "../../shared/runner";
import { applyResultOf, ELEVATE_HELPER_PATH, signerListOf } from "../../sudo";
import type { ApplyOutcome, ElevateSigners, SignerList } from "../../sudo";

const HELPER_TIMEOUT_MS = 30_000;

/** The signers of a Linux node: the elevate helper, run by the node service, which must be root. */
export class LinuxElevateSigners implements ElevateSigners {
  constructor(private readonly parts: { run: Runner; isRoot: () => boolean }) {}

  async list(): Promise<SignerList | undefined> {
    // The helper reads root files. A service that is not root cannot list, and the route says so.
    if (!this.parts.isRoot()) return undefined;

    try {
      const result = await this.parts.run(ELEVATE_HELPER_PATH, ["devices", "list"], { timeoutMs: HELPER_TIMEOUT_MS });
      return result.code === 0 ? signerListOf(JSON.parse(result.stdout.trim())) : undefined;
    } catch {
      return undefined;
    }
  }

  async apply(ticket: string): Promise<ApplyOutcome> {
    if (!this.parts.isRoot()) return { error: "the node service does not run as root" };

    try {
      const result = await this.parts.run(ELEVATE_HELPER_PATH, ["devices", "apply", ticket], {
        timeoutMs: HELPER_TIMEOUT_MS,
      });
      if (result.code !== 0) return { error: result.stderr.trim() || `the helper failed (exit ${result.code})` };
      const answer = applyResultOf(result.stdout.trim());

      return answer ? { result: answer } : { error: "the helper gave an unknown answer" };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
