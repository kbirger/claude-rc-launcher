import { ELEVATE_HELPER_PATH } from "../../sudo";
import { downloadAsset, installWithBackup, restorePrevious, sha256 } from "../../updates";
import type { ComponentResult } from "../../updates";
import type { UpdateEnv } from "./update";

const VERSION_TIMEOUT_MS = 10_000;
const VERSION_LINE_RE = /^\d+\.\d+\.\d+\S*$/;

/**
 * The helper of the release, for a node where `elevate install` put the helper. Returns undefined, and downloads
 * nothing, when `ELEVATE_HELPER_PATH` does not exist. Throws ReleaseError when a download fails or the sum does not
 * match SHA256SUMS.
 */
export async function fetchHelper(
  env: UpdateEnv,
  cpu: "x64" | "arm64",
  release: string | undefined,
): Promise<Uint8Array | undefined> {
  if (!env.exists(ELEVATE_HELPER_PATH)) return undefined;
  return downloadAsset(env, `claude-rc-elevate-linux-${cpu}`, release);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What `elevate update` needs besides the machine. */
export interface HelperUpdateOptions {
  /** The release tag. Default: the release of the running launcher (`v<version>`). */
  release?: string;
  isRoot: () => boolean;
  log: (line: string) => void;
}

/** The CPU of the helper build for `elevate update`, after the checks that it can run here. Throws when it cannot. */
function helperUpdateCpu(env: UpdateEnv, options: HelperUpdateOptions): "x64" | "arm64" {
  if (!options.isRoot()) throw new Error("elevate update needs root. Run: sudo claude-rc-launcher elevate update");

  if (!env.exists(ELEVATE_HELPER_PATH)) {
    throw new Error(`${ELEVATE_HELPER_PATH} is not installed. Run: sudo claude-rc-launcher elevate install`);
  }

  if (env.arch === "x64" || env.arch === "arm64") return env.arch;
  throw new Error(`there is no helper build for the CPU architecture ${env.arch}`);
}

/**
 * `claude-rc-launcher elevate update`: puts the helper of a release at `ELEVATE_HELPER_PATH`, as the service update
 * does on a root node. A user-scope node skips the helper in its update, so root runs this after the node updates.
 * Throws for a caller that is not root, a node without the helper, or a CPU without a helper build.
 */
export async function updateHelperFromRelease(env: UpdateEnv, options: HelperUpdateOptions): Promise<ComponentResult> {
  const cpu = helperUpdateCpu(env, options);
  const release = options.release ?? `v${env.version}`;

  try {
    const binary = await downloadAsset(env, `claude-rc-elevate-linux-${cpu}`, release);
    options.log(`downloaded claude-rc-elevate of ${release}; sha256 matches SHA256SUMS`);
    return installHelper(env, binary, release, options.log);
  } catch (error) {
    return { status: "failed", error: message(error) };
  }
}

/** The version `<helper> version` prints (the bare version on one line), or undefined when it does not answer. */
function helperVersion(env: UpdateEnv, helper: string): string | undefined {
  const runResult = env.run([helper, "version"], { timeoutMs: VERSION_TIMEOUT_MS });
  const line = runResult.stdout.trim().split("\n")[0]?.trim() ?? "";
  return runResult.code === 0 && VERSION_LINE_RE.test(line) ? line : undefined;
}

/**
 * Puts `binary` at `ELEVATE_HELPER_PATH`, with the old file kept as `.prev`, unless the sums match. `installWithBackup`
 * writes `<helper>.new` with mode 755 (the mode `elevate install` sets) as root, and renames it over the helper. The
 * new helper must answer `version` with the release version (any version, when `release` is undefined). If it does
 * not, the `.prev` file goes back. It never touches the helper config or the sudoers file.
 */
export function installHelper(
  env: UpdateEnv,
  binary: Uint8Array,
  release: string | undefined,
  log: (line: string) => void,
): ComponentResult {
  try {
    return replaceHelper(env, binary, release?.replace(/^v/, ""), log);
  } catch (error) {
    return { status: "failed", error: message(error) };
  }
}

/** The `from` field of a result, when the old helper told its version. */
const fromField = (from: string | undefined): { from?: string } => (from === undefined ? {} : { from });

/** The install of `installHelper`. `wanted` is the release version without the `v`, or undefined for any version. */
function replaceHelper(
  env: UpdateEnv,
  binary: Uint8Array,
  wanted: string | undefined,
  log: (line: string) => void,
): ComponentResult {
  if (sha256(env.readFile(ELEVATE_HELPER_PATH)) === sha256(binary)) {
    log("the helper is up to date");
    return { status: "up-to-date" };
  }

  const from = helperVersion(env, ELEVATE_HELPER_PATH);
  installWithBackup(env, ELEVATE_HELPER_PATH, binary);
  log(`copied the old helper to ${ELEVATE_HELPER_PATH}.prev`);
  const to = helperVersion(env, ELEVATE_HELPER_PATH);

  if (to !== undefined && (wanted === undefined || to === wanted)) {
    log(`new helper answers ${to}`);
    return { status: "updated", ...fromField(from), to };
  }

  const why =
    to === undefined
      ? "the new helper did not answer version"
      : `the new helper answers ${to}, not the release version ${wanted}`;

  return {
    status: "failed",
    ...fromField(from),
    error: restorePrevious(env, ELEVATE_HELPER_PATH)
      ? `${why}. The previous helper was restored`
      : `${why}, and ${ELEVATE_HELPER_PATH}.prev could not be restored`,
  };
}
