import type { RunResult, Runner } from "../../shared/runner";
import { applyResultOf, ELEVATE_CONFIG_PATH, ELEVATE_HELPER_PATH, OLD_HELPER, signerListingOf } from "../../sudo";
import type { ApplyOutcome, ElevateSigners, SignerListing } from "../../sudo";

const HELPER_TIMEOUT_MS = 30_000;
/** The exit code of the helper for a usage error: a helper from before the devices mode. */
const EXIT_USAGE = 2;
/** The exit code of `devices apply` for a final refusal of the ticket. 1 is any other failure. */
const EXIT_REFUSED = 3;
/** What sudo prints when the account has no NOPASSWD line for the command. */
const NO_SUDOERS_RE = /password is required|not allowed to execute|may not run sudo/i;
const NO_SUDOERS_LINE =
  "the service user has no sudoers line for the helper. Run: sudo claude-rc-launcher elevate install --service-user <user>";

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
  // A node without the sudoers line has no sudo until the owner adds it: not a failure to try again.
  if (result.code !== 0 && result.stderr.startsWith(NO_SUDOERS_LINE)) return { kind: "none", reason: result.stderr };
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

/** The failure of a `sudo -n` run that found no sudoers line, with the command that adds it. */
function withSudoersHint(result: RunResult): RunResult {
  if (result.code === 0 || !NO_SUDOERS_RE.test(result.stderr)) return result;
  return { ...result, stderr: `${NO_SUDOERS_LINE}: ${result.stderr.trim()}` };
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The signers of a Linux node: the elevate helper. The helper reads and writes root files, so a node that is not root
 * runs it through `sudo -n`, with the line that `elevate install --service-user` adds. That line allows only
 * `devices list` and `devices apply`, and `apply` checks the signature of a signer itself.
 */
export class LinuxElevateSigners implements ElevateSigners {
  constructor(private readonly parts: LinuxSignerParts) {}

  async list(): Promise<SignerListing> {
    const missing = this.missing();
    if (missing) return { kind: "none", reason: missing };

    try {
      return listingOf(await this.helper(["devices", "list"]));
    } catch (error) {
      return { kind: "unavailable", reason: errorText(error) };
    }
  }

  async apply(ticket: string): Promise<ApplyOutcome> {
    try {
      return outcomeOf(await this.helper(["devices", "apply", ticket]));
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  /** Runs the helper as root: directly when the node is root, else through `sudo -n`. */
  private async helper(args: string[]): Promise<RunResult> {
    const options = { timeoutMs: HELPER_TIMEOUT_MS };
    if (this.parts.isRoot()) return this.parts.run(ELEVATE_HELPER_PATH, args, options);
    return withSudoersHint(await this.parts.run("sudo", ["-n", ELEVATE_HELPER_PATH, ...args], options));
  }

  /** Why this node has no sudo, or undefined when the helper and its config are there. */
  private missing(): string | undefined {
    if (!this.parts.exists(ELEVATE_HELPER_PATH)) return "the elevate helper is not installed";
    if (!this.parts.exists(ELEVATE_CONFIG_PATH)) return "the elevate helper is not set up";

    return undefined;
  }
}
