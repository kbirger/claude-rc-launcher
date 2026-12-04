import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { win32 } from "node:path";
import { isObject } from "../../shared/requests";
import { VERSION } from "../../shared/version";
import { RELEASE_TAG_RE, UpdateReporter, UpdateRefused } from "../../updates";
import type { ReleaseIo, UpdateHooks, UpdateReport } from "../../updates";
import { windowsClientLookup } from "./clients";
import {
  PENDING_FILE,
  pendingPath,
  SERVICE_EXE,
  STAY_ACTIVE_SECONDS,
  UPDATE_EXIT_CODE,
  WIN_ASSET,
  WIN_CLIENT_ASSET,
  WINSW_EXE,
} from "./updatefiles";
import { WinUpdateRun } from "./WinUpdateRun";

/**
 * Self-update of a Windows node. A running .exe can be renamed but not overwritten, so the swap is two renames:
 * `<exe>` becomes `<exe>.prev`, then `<exe>.new` becomes `<exe>`. Then the agent writes `update-pending.json` and
 * exits with a non-zero code, and WinSW restarts it (restart on failure). deploy/windows/claude-rc-launcher-run.ps1
 * starts the agent and puts `<exe>.prev` back if the new agent does not stay up. The new agent deletes the file
 * after STAY_ACTIVE_SECONDS: the update is kept. The Linux updater (platform/linux/update.ts) is not used here.
 *
 * The client copies (`claude-rc.exe`) are updated first, the same way. This works only when the service account may
 * write the client folder (an administrator account can). When a write is refused, the client stays as it was and
 * the report says to update it by hand. That failure does not stop the service update.
 */

export {
  PENDING_FILE,
  pendingPath,
  SERVICE_EXE,
  STAY_ACTIVE_SECONDS,
  UPDATE_EXIT_CODE,
  WIN_ASSET,
  WIN_CLIENT_ASSET,
  WINSW_EXE,
};

const VERSION_TIMEOUT_MS = 10_000;
const PREFIX = "claude-rc-launcher";

/** What the updater needs from the machine. Tests replace all of it. */
export interface WinUpdateEnv extends Pick<ReleaseIo, "fetch"> {
  platform: string;
  arch: string;
  /** The running executable: `<install dir>\claude-rc-launcher.exe` for the installed service. */
  execPath: string;
  version: string;
  dataDir: string;
  /** The client copies on this machine (the same lookup as the version list of `GET /node`). */
  clients(): string[];
  exists(path: string): boolean;
  readFile(path: string): Uint8Array;
  writeFile(path: string, data: Uint8Array): void;
  /** Moves `from` over `to`. Works for a running executable. Replaces an existing `to`. */
  rename(from: string, to: string): void;
  remove(path: string): void;
  /** The version a binary reports with `--version` (`<prefix> <version>`, the service prefix by default), or undefined if it does not answer. */
  versionOf(exe: string, prefix?: string): string | undefined;
  now(): Date;
  /** Ends this process shortly (so that the answer to the request can be sent), with UPDATE_EXIT_CODE. */
  scheduleExit: () => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function refuseUnlessInstalled(env: WinUpdateEnv): void {
  const exe = env.execPath;

  if (env.platform !== "win32")
    throw new UpdateRefused(409, `the Windows update works on Windows only (this is ${env.platform})`);
  if (env.arch !== "x64") throw new UpdateRefused(409, `unsupported CPU architecture: ${env.arch}`);

  if (win32.basename(exe).toLowerCase() !== SERVICE_EXE) {
    throw new UpdateRefused(409, `this process is not the installed service: it runs from ${exe}, not ${SERVICE_EXE}`);
  }

  const wrapper = win32.join(win32.dirname(exe), WINSW_EXE);
  if (!env.exists(wrapper))
    throw new UpdateRefused(409, `this process is not the installed service: ${wrapper} is missing`);
}

export function createWindowsUpdater(
  env: WinUpdateEnv,
  hooks: UpdateHooks = {},
): { run(release?: string): Promise<UpdateReport> } {
  const reporter = new UpdateReporter(hooks);
  let busy = false;

  /** Runs one update. A failure that is no refusal is reported to the hooks, and thrown again. */
  const runUpdate = async (release: string | undefined): Promise<UpdateReport> => {
    try {
      return await new WinUpdateRun(env, reporter, release).execute();
    } catch (error) {
      if (!(error instanceof UpdateRefused)) {
        reporter.step({ step: "failed", detail: message(error) });
        reporter.log(message(error));
      }

      throw error;
    }
  };

  return {
    async run(release) {
      if (release !== undefined && !RELEASE_TAG_RE.test(release))
        throw new UpdateRefused(400, "release must be a version tag such as v1.2.3");
      if (busy) throw new UpdateRefused(409, "another update is running on this machine");
      busy = true;
      let keepLock = false;

      try {
        refuseUnlessInstalled(env);
        const report = await runUpdate(release);
        // The agent exits soon. A second run before that would overwrite the .prev backup with the new binary.
        keepLock = report.status === "restarting";
        return report;
      } finally {
        if (!keepLock) busy = false;
      }
    },
  };
}

/**
 * Call once at start-up. If an update is pending and this process is the new version, the update is kept after
 * STAY_ACTIVE_SECONDS: the marker file is deleted, and the launcher will not roll back. A process that is not the
 * new version leaves the file alone.
 */
export function confirmPendingUpdate(options: {
  dataDir: string;
  version: string;
  exists(path: string): boolean;
  readFile(path: string): Uint8Array;
  remove(path: string): void;
  after(ms: number, fn: () => void): void;
  log(line: string): void;
}): void {
  const file = pendingPath(options.dataDir);
  if (!options.exists(file)) return;
  let to: unknown;

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(options.readFile(file)));
    to = isObject(parsed) ? parsed.to : undefined;
  } catch {
    return; // the launcher removes a file it cannot read
  }

  if (to !== options.version) return;
  options.after(STAY_ACTIVE_SECONDS * 1000, () => {
    try {
      options.remove(file);
      options.log(`the update to ${options.version} stayed up for ${STAY_ACTIVE_SECONDS} seconds: it is kept`);
    } catch (error) {
      options.log(`cannot delete ${file}: ${message(error)}. The launcher may roll the update back`);
    }
  });
}

/** The real machine. `scheduleExit` is the caller's, so that it can end the instances first. */
export function realWinUpdateEnv(options: { dataDir: string; scheduleExit: () => void }): WinUpdateEnv {
  // windowsDriver builds its own lookup with the same function for `clients` of `GET /node`.
  return {
    clients: windowsClientLookup(),
    fetch: globalThis.fetch,
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
    version: VERSION,
    dataDir: options.dataDir,
    exists: (path) => existsSync(path),
    readFile: (path) => readFileSync(path),
    writeFile: (path, data) => {
      writeFileSync(path, data);
    },
    rename: (from, to) => {
      renameSync(from, to);
    },
    remove: (path) => {
      rmSync(path, { force: true });
    },
    versionOf(path, prefix = PREFIX) {
      const spawnSyncReturns = spawnSync(path, ["--version"], {
        timeout: VERSION_TIMEOUT_MS,
        encoding: "utf8",
        windowsHide: true,
      });
      // Node leaves the output null when the command did not start, although the types say string.
      const output: { stdout: string | null } = spawnSyncReturns;
      const line = (output.stdout ?? "").trim().split("\n")[0]?.trim() ?? "";
      return spawnSyncReturns.status === 0 && line.startsWith(`${prefix} `)
        ? line.slice(prefix.length + 1).trim()
        : undefined;
    },
    now: () => new Date(),
    scheduleExit: options.scheduleExit,
  };
}
