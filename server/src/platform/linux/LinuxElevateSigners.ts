import type { RunResult, Runner } from "../../shared/runner";
import { applyResultOf, ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH, OLD_HELPER, signerListingOf } from "../../sudo";
import type { ApplyOutcome, ElevateSigners, SignerListing } from "../../sudo";

const HELPER_TIMEOUT_MS = 30_000;
/** The exit code of the helper for a usage error: a helper from before the devices mode. */
const EXIT_USAGE = 2;
/** The exit code of `devices apply` for a final refusal of the ticket. 1 is any other failure. */
const EXIT_REFUSED = 3;

export interface LinuxSignerParts {
  run: Runner;
  isRoot: () => boolean;
  /** Whether a file is there: the helper and its config. */
  exists: (path: string) => boolean;
}

function failureText(result: RunResult): string {
  return result.stderr.trim() || `the helper failed (exit ${result.code})`;
}

/** The listing of a finished `devices list` run. */
function listingOf(result: RunResult): SignerListing {
  if (result.code === EXIT_USAGE) return { kind: "none", reason: OLD_HELPER };
  if (result.code !== 0) return { kind: "unavailable", reason: failureText(result) };

  try {
    return signerListingOf(JSON.parse(result.stdout.trim()));
  } catch {
    return { kind: "unavailable", reason: "the helper gave an answer that is not JSON" };
  }
}

/** The outcome of a finished `devices apply` run. */
function outcomeOf(result: RunResult): ApplyOutcome {
  if (result.code === EXIT_REFUSED) return { error: failureText(result), refused: true };
  if (result.code !== 0) return { error: failureText(result) };
  const answer = applyResultOf(result.stdout.trim());

  return answer ? { result: answer } : { error: "the helper gave an unknown answer" };
}

/** The signers of a Linux node: the elevate helper, run by the node service, which must be root. */
export class LinuxElevateSigners implements ElevateSigners {
  constructor(private readonly parts: LinuxSignerParts) {}

  async list(): Promise<SignerListing> {
    const missing = this.missing();
    if (missing) return { kind: "none", reason: missing };

    try {
      return listingOf(
        await this.parts.run(ELEVATE_HELPER_PATH, ["devices", "list"], { timeoutMs: HELPER_TIMEOUT_MS }),
      );
    } catch (error) {
      return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async apply(ticket: string): Promise<ApplyOutcome> {
    if (!this.parts.isRoot()) return { error: "the node service does not run as root" };

    try {
      return outcomeOf(
        await this.parts.run(ELEVATE_HELPER_PATH, ["devices", "apply", ticket], { timeoutMs: HELPER_TIMEOUT_MS }),
      );
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Why this node has no sudo, or undefined when the helper and its config are there. */
  private missing(): string | undefined {
    // The helper reads root files. A service that is not root cannot list.
    if (!this.parts.isRoot()) return "the node service does not run as root";
    if (!this.parts.exists(ELEVATE_HELPER_PATH)) return "the elevate helper is not installed";
    if (!this.parts.exists(ELEVATE_CONFIG_PATH)) return "the elevate helper is not set up";

    return undefined;
  }
}
