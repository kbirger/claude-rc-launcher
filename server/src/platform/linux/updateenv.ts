import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../../config";
import { HostPlatform } from "../../shared/HostPlatform";
import { run, runAsync, SYSTEM_PATH } from "../../shared/runner";
import { VERSION } from "../../shared/version";
import type { BlueprintIo } from "./authentikupdate";
import { readRegisteredClients } from "./installs";
import type { UpdateEnv } from "./update";

const TEMP_PREFIX = "claude-rc-update-";

type Lstat = (value: string) => { uid: number; mode: number };

/** The machine parts the client registry needs. Tests replace them. */
export interface RegistryFs {
  lstat?: Lstat;
  readFile?: (path: string) => string;
  warn?: (line: string) => void;
}

/** `lstat` for the registry reader: it does not follow symlinks, and a missing path is `undefined`. */
export function registryStat(lstat: Lstat): (value: string) => { uid: number; mode: number } | undefined {
  return (item) => {
    try {
      const stats = lstat(item);
      return { uid: stats.uid, mode: stats.mode };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
  };
}

/**
 * Whether the updater may run and rewrite a registered client as root: on POSIX the real file is a regular file owned
 * by root that no one else can write, in a directory that is owned by root and that no one else can write. Any
 * error means no. Each refused path is logged once.
 */
export function trustedClientCheck(lstat: Lstat, warn: (line: string) => void): (realPath: string) => boolean {
  const warned = new Set<string>();

  const reject = (item: string, why: string) => {
    if (!warned.has(item)) {
      warned.add(item);
      warn(`client registry: ignoring ${item}: ${why}`);
    }

    return false;
  };

  return (realPath) => {
    try {
      const stats = lstat(realPath);
      if ((stats.mode & 0o170000) !== 0o100000) return reject(realPath, "not a regular file");
      if (stats.uid !== 0) return reject(realPath, "not owned by root");
      if ((stats.mode & 0o022) !== 0) return reject(realPath, "writable by group or others");
      const dir = path.dirname(realPath);
      const harness = lstat(dir);
      if ((harness.mode & 0o170000) !== 0o040000) return reject(realPath, `${dir} is not a directory`);
      if (harness.uid !== 0) return reject(realPath, `${dir} is not owned by root`);
      if ((harness.mode & 0o022) !== 0) return reject(realPath, `${dir} is writable by group or others`);
      return true;
    } catch (error) {
      return reject(realPath, error instanceof Error ? error.message : String(error));
    }
  };
}

/**
 * Throws unless `dir` and every folder above it, up to /, are owned by root with no group or other write bit. This is the
 * rule of the helper (`rootOnly` in elevate/paths.go). The sticky bit does not excuse a writable folder.
 */
export function assertRootOnlyFolder(
  dir: string,
  lstat: Lstat = lstatSync,
  realpath: (value: string) => string = realpathSync,
): void {
  for (let current = realpath(dir); ; current = path.dirname(current)) {
    const stats = lstat(current);
    const why =
      stats.uid !== 0
        ? `owner uid ${stats.uid}`
        : (stats.mode & 0o002) !== 0
          ? "others can write"
          : (stats.mode & 0o020) !== 0
            ? "group can write"
            : "";
    if (why !== "") throw new Error(`${current} can be written by a user other than root (${why})`);
    if (current === path.dirname(current)) return;
  }
}

/** The real disk and network of the blueprint step. The service runs as root, so the files belong to root. */
export function realBlueprintIo(): BlueprintIo {
  return {
    readFile: (file) => readFileSync(file),
    assertOwnerOnly(file) {
      HostPlatform.current().assertOwnerOnly(file);
    },
    assertRootOnlyFolder(dir) {
      assertRootOnlyFolder(dir);
    },
    writeFile(file, data, mode) {
      writeFileSync(file, data, { mode });
      // The mode of writeFileSync follows the umask, and the folder of authentik needs files that it can read.
      chmodSync(file, mode);
    },
    rename: (from, to) => {
      renameSync(from, to);
    },
    remove: (file) => {
      rmSync(file, { force: true });
    },
    exists: (file) => existsSync(file),
    mkdirp: (dir) => void mkdirSync(dir, { recursive: true, mode: 0o755 }),
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
  };
}

/**
 * The real machine for the service updater. The service runs as root, so commands run without sudo. The watchdog
 * runs in a transient systemd unit, which is not part of the service and so survives its restart.
 */
export function realUpdateEnv(
  cfg: Pick<Config, "serviceHome" | "scope"> & Partial<Pick<Config, "authentik">>,
  fs: RegistryFs = {},
): UpdateEnv {
  const lstat: Lstat = fs.lstat ?? ((item) => lstatSync(item));
  const warn = fs.warn ?? console.warn;
  return {
    fetch: globalThis.fetch,
    run,
    runAsync,
    writeTemp(name, data) {
      const dir = mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
      const file = path.join(dir, name);
      writeFileSync(file, data, { mode: 0o600 });
      return file;
    },
    removeTemp(item) {
      const dir = path.dirname(item);
      if (path.basename(dir).startsWith(TEMP_PREFIX)) rmSync(dir, { recursive: true, force: true });
    },
    platform: HostPlatform.current().name,
    arch: process.arch,
    execPath: process.execPath,
    version: VERSION,
    scope: cfg.scope,
    exists: (file) => existsSync(file),
    readFile: (file) => readFileSync(file),
    realpath: (file) => realpathSync(file),
    pathEnv: process.env.PATH ?? process.env.Path ?? "",
    registeredClients: () =>
      readRegisteredClients(
        {
          readFile: fs.readFile ?? ((item) => readFileSync(item, "utf8")),
          stat: registryStat(lstat),
        },
        warn,
      ),
    trustedClient: trustedClientCheck(lstat, warn),
    homes: [cfg.serviceHome, "/root"],
    ...(cfg.authentik ? { authentik: cfg.authentik, blueprintIo: realBlueprintIo() } : {}),
    startWatchdog(script) {
      const unit = `claude-rc-update-${Date.now()}`;
      const runResult = run(
        ["systemd-run", "--collect", "--unit", unit, `--setenv=PATH=${SYSTEM_PATH}`, "/bin/sh", "-c", script],
        { timeoutMs: 30_000 },
      );
      if (runResult.code !== 0)
        throw new Error(`systemd-run exit ${runResult.code}${runResult.stderr ? `: ${runResult.stderr.trim()}` : ""}`);
    },
  };
}
