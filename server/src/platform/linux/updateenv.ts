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

/** Why an entry is not of the wanted type, owned by root and writable by root only, or `undefined`. */
function rootOnlyProblem(stats: ReturnType<Lstat>, typeBits: number, typeName: string): string | undefined {
  if ((stats.mode & 0o170000) !== typeBits) return `not ${typeName}`;
  if (stats.uid !== 0) return "not owned by root";
  if ((stats.mode & 0o022) !== 0) return "writable by group or others";
  return undefined;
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
      const fileProblem = rootOnlyProblem(lstat(realPath), 0o100000, "a regular file");
      if (fileProblem !== undefined) return reject(realPath, fileProblem);
      const dir = path.dirname(realPath);
      const folderProblem = rootOnlyProblem(lstat(dir), 0o040000, "a directory");
      if (folderProblem !== undefined) return reject(realPath, `${dir} is ${folderProblem}`);
      return true;
    } catch (error) {
      return reject(realPath, error instanceof Error ? error.message : String(error));
    }
  };
}

/** The real disk and network of the blueprint step. The service runs as root, so the files belong to root. */
export function realBlueprintIo(): BlueprintIo {
  return {
    readFile: (file) => readFileSync(file),
    assertOwnerOnly(file) {
      HostPlatform.current().assertOwnerOnly(file);
    },
    assertRootOnlyFolder(dir) {
      HostPlatform.current().assertRootOnlyFolder(dir);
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
export function linuxUpdateEnv(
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
