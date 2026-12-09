import { VERSION } from "../../server/src/shared/version";
import { installWithBackup, restorePrevious, ReleaseError } from "../../server/src/updates/release";
import type { ReleaseIo } from "../../server/src/updates/release";
import type { Flags } from "./args";
import { ExitError } from "./creds";
import { obtainBinary, releaseCpu, sha256, hostSys } from "./nodesetup";
import type { Sys } from "./nodesetup";

const NAME = "claude-rc";
const VERSION_TIMEOUT_MS = 10_000;

/** The path of the running binary. A source run, which has another file name, is refused. */
function installedBinary(sys: Sys): string {
  const exe = sys.execPath ?? process.execPath;
  const base = exe.split(/[\\/]/).pop();
  if (base !== NAME && base !== `${NAME}.exe`)
    throw new ExitError("claude-rc update works on the installed binary only. This looks like a source run", 1);
  return exe;
}

/** The checks of `update`: this must be the installed binary, on an operating system and a CPU that have a release build. */
function checkSelfUpdate(sys: Sys): { exe: string; cpu: "x64" | "arm64" } {
  const exe = installedBinary(sys);
  if (sys.platform === "win32")
    throw new ExitError(
      "updating on Windows is not supported yet. Download the new claude-rc-windows-x64.exe from the release page",
      1,
    );
  if (sys.platform !== "linux" && sys.platform !== "darwin")
    throw new ExitError(`unsupported operating system: ${sys.platform}`, 1);
  const cpu = releaseCpu(sys);
  if (!cpu) throw new ExitError(`unsupported CPU architecture: ${sys.arch}`, 1);
  return { exe, cpu };
}

/** The commands of the release code. Elevate only when this user cannot write to the directory of the binary. */
function releaseIoFor(sys: Sys, exe: string): { io: ReleaseIo; plain: boolean } {
  const dir = exe.slice(0, Math.max(exe.lastIndexOf("/"), 0)) || "/";
  const plain = sys.writable?.(dir) ?? false;

  const run = (args: string[]) => {
    if (!plain) return sys.sudo(args);
    const outcome = sys.run(args);
    return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr ?? "" };
  };

  return { io: { fetch: sys.fetch, run, writeTemp: sys.writeTemp, removeTemp: sys.removeTemp }, plain };
}

/** The version that the new binary prints for `--version`, or `undefined` when it does not run as `claude-rc`. */
function newBinaryVersion(sys: Sys, exe: string): string | undefined {
  const ran = sys.run([exe, "--version"], { timeoutMs: VERSION_TIMEOUT_MS });
  const line = ran.stdout.trim().split("\n")[0] ?? "";
  return ran.code === 0 && line.startsWith(`${NAME} `) ? line.slice(NAME.length + 1) : undefined;
}

/** Puts the previous binary back after a new binary that does not run. It always throws. */
function rollBackSelfUpdate(io: ReleaseIo, exe: string, plain: boolean): never {
  if (!restorePrevious(io, exe)) {
    throw new ExitError(
      `the update failed and the previous binary could not be restored. The NEW binary is still installed and does not run. The previous binary is at ${exe}.prev. To restore it by hand, run: ${plain ? "" : "sudo "}mv -f ${exe}.prev ${exe}`,
      1,
    );
  }

  throw new ExitError(
    `the update failed: the new binary did not answer --version with a claude-rc version line within ${VERSION_TIMEOUT_MS / 1000} seconds. The previous binary was restored`,
    1,
  );
}

/**
 * `claude-rc update`: replaces this client binary with a release build. The previous binary is kept as `.prev` and
 * comes back if the new one does not run. Nothing else is touched and the hub is not called.
 */
export async function selfUpdate(options: { flags: Flags; out: (line: string) => void; sys?: Sys }): Promise<void> {
  const sys = options.sys ?? hostSys;
  const { flags, out } = options;
  const { exe, cpu } = checkSelfUpdate(sys);
  const binary = await obtainBinary(sys, flags, `${NAME}-${sys.platform}-${cpu}`, out);

  if (sha256(binary) === sha256(sys.readFile(exe))) {
    out(`claude-rc is already up to date (${VERSION})`);
    return;
  }

  const { io, plain } = releaseIoFor(sys, exe);

  try {
    installWithBackup(io, exe, binary);
  } catch (error) {
    if (error instanceof ReleaseError) throw new ExitError(error.message, 1);
    throw error;
  }

  const version = newBinaryVersion(sys, exe);
  if (version === undefined) rollBackSelfUpdate(io, exe, plain);
  out(`updated ${exe} from ${VERSION} to ${version} (the previous binary is kept as ${exe}.prev)`);
}
