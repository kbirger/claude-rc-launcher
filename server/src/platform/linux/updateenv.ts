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
import { serviceLayout } from "./installedservice";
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

/** The disk and network of the blueprint step. The service runs as root, so the files belong to root. */
export function diskBlueprintIo(): BlueprintIo {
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

/** The parts of PATH inside `home`: the only client copies that a user-scope service can rewrite. */
function pathInside(pathEnv: string, home: string): string {
  const prefix = `${home.replace(/\/+$/, "")}/`;
  return pathEnv
    .split(":")
    .filter((part) => part.startsWith(prefix))
    .join(":");
}

/**
 * Where the updater looks for client copies. A system-scope service (root) reads the client registry and looks in the
 * homes of the service user and of root. A user-scope service rewrites only what its account owns: no registry (its
 * entries are root installs), only its own home, and only PATH folders inside that home.
 */
function clientSearch(cfg: Pick<Config, "serviceHome" | "scope">, readRegistry: () => string[]) {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";

  if (cfg.scope === "user") {
    return { pathEnv: pathInside(pathEnv, cfg.serviceHome), homes: [cfg.serviceHome], registeredClients: () => [] };
  }

  return { pathEnv, homes: [cfg.serviceHome, "/root"], registeredClients: readRegistry };
}

/** The command that starts the watchdog: a transient unit of the system manager, or of the user's own manager. */
function watchdogCommand(scope: "system" | "user", unit: string, script: string): string[] {
  const manager = scope === "user" ? ["--user"] : [];
  return [
    "systemd-run",
    ...manager,
    "--collect",
    "--unit",
    unit,
    `--setenv=PATH=${SYSTEM_PATH}`,
    "/bin/sh",
    "-c",
    script,
  ];
}

/**
 * The machine for the service updater. Commands run as the service: root in system scope, the service user in user
 * scope. The watchdog runs in a transient systemd unit of the same manager as the service, which is not part of the
 * service and so survives its restart.
 */
export function linuxUpdateEnv(
  cfg: Pick<Config, "serviceHome" | "scope"> & Partial<Pick<Config, "authentik">>,
  fs: RegistryFs = {},
): UpdateEnv {
  const lstat: Lstat = fs.lstat ?? ((item) => lstatSync(item));
  const warn = fs.warn ?? console.warn;
  const readRegistry = () =>
    readRegisteredClients(
      { readFile: fs.readFile ?? ((item) => readFileSync(item, "utf8")), stat: registryStat(lstat) },
      warn,
    );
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
    layout: serviceLayout(cfg.scope, cfg.serviceHome),
    exists: (file) => existsSync(file),
    readFile: (file) => readFileSync(file),
    realpath: (file) => realpathSync(file),
    ...clientSearch(cfg, readRegistry),
    trustedClient: trustedClientCheck(lstat, warn),
    ...(cfg.authentik ? { authentik: cfg.authentik, blueprintIo: diskBlueprintIo() } : {}),
    startWatchdog(script) {
      const unit = `claude-rc-update-${Date.now()}`;
      const runResult = run(watchdogCommand(cfg.scope, unit, script), { timeoutMs: 30_000 });
      if (runResult.code !== 0)
        throw new Error(`systemd-run exit ${runResult.code}${runResult.stderr ? `: ${runResult.stderr.trim()}` : ""}`);
    },
  };
}
