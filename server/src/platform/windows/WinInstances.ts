import { closeSync, mkdirSync, openSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  OperationGuard,
  isValidPatch,
  PROBE_INTERVAL_MS,
  REFUSED_EXIT_CODE,
  sameSettings,
  SETTLE_MS,
  settleReason,
  waitSettled,
  repoKind,
  argsWith,
  settingsFromArgs,
  defaultName,
  instanceId,
  isValidName,
  runAsPolicyFor,
} from "../../instances";
import type {
  BackgroundProcess,
  Instance,
  Instances,
  InstanceSettings,
  ProbeResult,
  RepoKind,
  RunAsCheck,
  SettingsPatch,
  SpawnMode,
  TrustCheck,
  TrustStore,
  UpdateResult,
  UsersInfo,
} from "../../instances";
import type { ClaudeRun } from "../../sessions";
import { adminEntry } from "../../shared/adminentry";
import { HttpError } from "../../shared/HttpError";
import { resolveWithinRoots } from "../../shared/paths";
import type { Runner } from "../../shared/runner";
import type { ElevateServiceStatus } from "../../sudo";
import { winRunner } from "./background";
import { treeMemory } from "./memory";
import type { WinProcess } from "./memory";
import { RestrictedTokenError } from "./token";

/**
 * The instance backend for a Windows node. Each instance is a `claude remote-control` child process.
 * The agent supervises it, like `Restart=always` in the systemd unit. Instances live and die with the agent:
 * a state file lists what should run, and `restore()` starts that list again after an agent restart.
 */

export interface WinInstanceOptions {
  roots: string[];
  serviceUser: string;
  serviceHome: string;
  claudeBin: string;
  claudeRcArgs: string[];
  namePrefix: string;
  /** Holds `instances.json` and `logs\<id>.log`. */
  instanceDir: string;
  /** The service account is an administrator: then it offers a restricted entry (default) and an `(admin)` entry. */
  serviceIsAdmin?: boolean;
  /**
   * Which entries the request in progress may run as. The `(admin)` entry is a name of its own, so the ceiling must list
   * it. Default: the service account only, with no person list.
   */
  runAs?: RunAsCheck;
  /**
   * The variables of an instance that has `sshRequests` on: the control pipe and the token. Called at each start of the
   * process, so a restart gets a new token. `allow` says which kinds of request the token may send. Without it the node
   * refuses the setting.
   */
  sshEnv?: (instanceId: string, allow: { ssh: boolean; sudo: boolean }) => Record<string, string>;
  /** A plain reason when the SSH client of the node is not usable. Checked when a change turns the setting on. */
  sshRefusal?: () => Promise<string | undefined>;
  /** Whether sudo requests can work now: the control pipe is open and the elevate service runs. Without it the node refuses the setting. */
  sudoGate?: ElevateServiceStatus;
}

export interface Spawned {
  pid: number;
  exited: Promise<number>;
}

export interface WinDeps {
  /** Starts a child with output appended to `logFile`. Throws if the program cannot be started. */
  spawn: (
    cmd: string,
    args: string[],
    options: { cwd: string; logFile: string; env?: Record<string, string> },
  ) => Spawned;
  /** Ends a process and its children. Resolves if the process is already gone. */
  killTree: (pid: number) => Promise<void>;
  /** The running processes with their memory. */
  snapshot: () => Promise<WinProcess[]>;
  /** Like `spawn`, but with a restricted copy of the service token. Required when `serviceIsAdmin` is true. */
  spawnRestricted?: WinDeps["spawn"];
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  resolvePath: (path: string, roots: string[]) => Promise<string>;
  trust: TrustStore;
  restartDelayMs: number;
  /** One operation at a time for each instance. */
  guard: OperationGuard;
  /** Tells if a folder is a git repository. `undefined` means it is not one. */
  repoKind: (dir: string) => Promise<RepoKind | undefined>;
}

const ID_RE = /^[0-9a-f]{12}$/;
const MAX_LOG_READ = 256 * 1024;
/** How long a process may take to end after taskkill reported an error. */
const KILL_GRACE_MS = 5_000;
/** The text that a server writes when a terminal `claude remote-control` already serves its folder. */
const REFUSED_TEXT = "already served";

interface Entry {
  id: string;
  path: string;
  name: string;
  /** Runs with the full service token (only an administrator service has this choice). */
  admin: boolean;
  settings: InstanceSettings;
  state: "active" | "activating" | "failed";
  startedAt: string | null;
  proc?: Spawned;
  stopping: boolean;
  wake?: () => void;
  done: Promise<void>;
  /** The exit of the last process. A new process clears it, so an old exit cannot count for the new one. */
  lastExit?: { code: number | null };
  /** The next start of a process comes at once, with no restart delay. This works for one start only. */
  skipWait?: boolean;
  /** Called when the supervisor has tried the next start, or when it ends. */
  onStart?: () => void;
  /** True when the supervisor loop has returned. */
  ended?: boolean;
}

type EntryBase = Pick<Entry, "id" | "path" | "name" | "admin" | "settings">;

/** Why a change of settings did not take: the code that the 409 carries, and the reason. */
interface SettingsFailure {
  code: "settings_refused" | "settings_failed";
  reason: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Sudo requests need the control pipe (`sshEnv`) and a gate that agrees: the pipe is open and the elevate service runs.
 */
async function refuseSudoRequests(
  patch: SettingsPatch | undefined,
  options: Pick<WinInstanceOptions, "sshEnv" | "sudoGate">,
): Promise<void> {
  if (patch?.sudoRequests !== true) return;
  if (!options.sshEnv || !options.sudoGate) throw new HttpError(400, "sudo requests are not turned on for this node");
  const reason = await options.sudoGate.refusal();
  if (reason) throw new HttpError(400, reason);
}

/** The checks of both settings that use the control pipe. */
async function refuseControlRequests(
  patch: SettingsPatch | undefined,
  options: Pick<WinInstanceOptions, "sshEnv" | "sshRefusal" | "sudoGate">,
): Promise<void> {
  await refuseSshRequests(patch, options);
  await refuseSudoRequests(patch, options);
}

/** A node with no SSH wiring (`sshEnv` is not set) refuses the setting, and so does a node with no usable SSH client. */
async function refuseSshRequests(
  patch: SettingsPatch | undefined,
  options: Pick<WinInstanceOptions, "sshEnv" | "sshRefusal">,
): Promise<void> {
  if (patch?.sshRequests !== true) return;
  if (!options.sshEnv) throw new HttpError(400, "SSH requests are not turned on for this node");
  const reason = await options.sshRefusal?.();
  if (reason) throw new HttpError(400, reason);
}

/** One record of the state file, as far as it is valid. The settings fields can be anything, from an older version. */
interface StateRecord {
  id: string;
  path: string;
  name: string;
  admin: unknown;
  createSession: unknown;
  spawnMode: unknown;
  sshRequests: unknown;
  sudoRequests: unknown;
}

/** The list of records in the parsed state file. Anything else is an empty list. */
function recordsOf(doc: unknown): unknown[] {
  const list: unknown = typeof doc === "object" && doc !== null ? Reflect.get(doc, "instances") : undefined;
  return Array.isArray(list) ? list : [];
}

const isInstanceId = (value: unknown): value is string => typeof value === "string" && ID_RE.test(value);

const isInstanceName = (value: unknown): value is string => typeof value === "string" && isValidName(value);

/** The record, or undefined when it has no valid id, path or name. */
function parseStateRecord(item: unknown): StateRecord | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const id: unknown = Reflect.get(item, "id");
  const path: unknown = Reflect.get(item, "path");
  const name: unknown = Reflect.get(item, "name");

  if (!isInstanceId(id)) return undefined;
  if (typeof path !== "string" || !isInstanceName(name)) return undefined;

  return {
    id,
    path,
    name,
    admin: Reflect.get(item, "admin"),
    createSession: Reflect.get(item, "createSession"),
    spawnMode: Reflect.get(item, "spawnMode"),
    sshRequests: Reflect.get(item, "sshRequests"),
    sudoRequests: Reflect.get(item, "sudoRequests"),
  };
}

/**
 * The settings of a restored instance: what the record holds, and the node defaults for what it lacks. SSH and sudo
 * requests stay on only when the record says true: anything else is off.
 */
function restoredSettings(record: StateRecord, defaults: InstanceSettings): InstanceSettings {
  const { createSession, spawnMode } = record;

  return {
    createSession: typeof createSession === "boolean" ? createSession : defaults.createSession,
    spawnMode: spawnMode === "same-dir" || spawnMode === "worktree" ? spawnMode : defaults.spawnMode,
    sshRequests: record.sshRequests === true,
    sudoRequests: record.sudoRequests === true,
  };
}

/** Copies only the fields of the patch that have a value. */
function definedFields(settingsPatch: SettingsPatch): SettingsPatch {
  const out: SettingsPatch = {};
  if (settingsPatch.createSession !== undefined) out.createSession = settingsPatch.createSession;
  if (settingsPatch.spawnMode !== undefined) out.spawnMode = settingsPatch.spawnMode;
  if (settingsPatch.sshRequests !== undefined) out.sshRequests = settingsPatch.sshRequests;
  if (settingsPatch.sudoRequests !== undefined) out.sudoRequests = settingsPatch.sudoRequests;
  return out;
}

export function bunSpawn(): WinDeps["spawn"] {
  return (cmd, args, { cwd, logFile, env }) => {
    mkdirSync(dirname(logFile), { recursive: true });
    const fd = openSync(logFile, "a");

    try {
      const subprocess = Bun.spawn([cmd, ...args], {
        cwd,
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      return { pid: subprocess.pid, exited: subprocess.exited };
    } finally {
      closeSync(fd); // the child has its own copy
    }
  };
}

/** `taskkill /T /F`: ends the process and everything it started. Exit code 128 means "no such process". */
export function taskkillTree(run: Runner): WinDeps["killTree"] {
  return async (pid) => {
    const runResult = await run("taskkill", ["/PID", String(pid), "/T", "/F"]);
    if (runResult.code !== 0 && runResult.code !== 128)
      throw new Error(runResult.stderr.trim() || `taskkill exited ${runResult.code}`);
  };
}

const sleepUnref = (ms: number) =>
  new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, ms);
    // A fake timer in a test can lack unref.
    (timeout as { unref?: () => void }).unref?.();
  });

export class WinInstances implements Instances {
  private entries = new Map<string, Entry>();
  /** The last save of the state file. Saves run one after another, so two saves never share the .tmp file. */
  private saving: Promise<void> = Promise.resolve();
  private deps: WinDeps;

  constructor(
    private o: WinInstanceOptions,
    /** The parts that reach the machine are required: `windowsMachine` in wiring.ts gives them. */
    deps: Partial<WinDeps> & Pick<WinDeps, "spawn" | "killTree" | "snapshot" | "trust">,
  ) {
    this.deps = {
      sleep: sleepUnref,
      now: () => new Date(),
      resolvePath: resolveWithinRoots,
      restartDelayMs: 10_000,
      repoKind,
      guard: new OperationGuard(),
      ...deps,
    };
    if (o.serviceIsAdmin && !this.deps.spawnRestricted) throw new Error("serviceIsAdmin needs spawnRestricted");
  }

  private adminName = () => adminEntry(this.o.serviceUser);

  private get runAs(): RunAsCheck {
    return this.o.runAs ?? runAsPolicyFor({ serviceUser: this.o.serviceUser }, () => undefined);
  }

  private stateFile = () => join(this.o.instanceDir, "instances.json");
  private logFile = (id: string) => join(this.o.instanceDir, "logs", `${id}.log`);

  /** The one check for a `user` field: the service account, plus `<user> (admin)` on an administrator service. Returns true for the admin entry. */
  private checkUser(user?: string): boolean {
    const admin = this.o.serviceIsAdmin === true && user === this.adminName();
    if (!admin && user !== undefined && user !== this.o.serviceUser)
      throw new HttpError(400, "this host cannot run instances as another user");
    this.runAs.check(user ?? this.o.serviceUser);
    return admin;
  }

  users(): Promise<UsersInfo> {
    const def = this.o.serviceUser;
    const names = (this.o.serviceIsAdmin ? [def, this.adminName()] : [def]).filter((name) => this.runAs.allows(name));
    return Promise.resolve({ selectable: names.length > 1, default: def, users: names.map((name) => ({ name })) });
  }

  dirOwnerFor(user?: string): Promise<undefined> {
    try {
      this.checkUser(user);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    return Promise.resolve(undefined);
  }

  async trustFilter(user?: string): Promise<TrustCheck> {
    this.checkUser(user);
    return this.deps.trust.checker(this.o.serviceHome);
  }

  private describe(entry: Entry): Instance {
    const inst: Instance = {
      id: entry.id,
      path: entry.path,
      name: entry.name,
      state: entry.state,
      startedAt: entry.startedAt,
      settings: { ...entry.settings },
    };
    if (this.o.serviceIsAdmin) inst.user = entry.admin ? this.adminName() : this.o.serviceUser;
    return inst;
  }

  list(): Promise<Instance[]> {
    return Promise.resolve(
      [...this.entries.values()]
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map((entry) => this.describe(entry)),
    );
  }

  async memory(background: Map<string, BackgroundProcess[]>): Promise<Map<string, number>> {
    const roots = new Map<string, number>();
    for (const entry of this.entries.values())
      if (entry.state === "active" && entry.proc) roots.set(entry.id, entry.proc.pid);
    const processes = await this.deps.snapshot().catch(() => []);
    return treeMemory(processes, roots, background);
  }

  /** Saves the list. A save waits for the one before it and reads the list when it runs, so the last call wins. */
  private persist(): Promise<void> {
    const next = this.saving.catch(() => {}).then(() => this.writeState());
    this.saving = next;
    return next;
  }

  private async writeState(): Promise<void> {
    const body = {
      version: 1,
      instances: [...this.entries.values()].map((entry) => ({
        id: entry.id,
        path: entry.path,
        name: entry.name,
        ...(entry.admin ? { admin: true } : {}),
        createSession: entry.settings.createSession,
        spawnMode: entry.settings.spawnMode,
        sshRequests: entry.settings.sshRequests,
        sudoRequests: entry.settings.sudoRequests,
      })),
    };
    await mkdir(this.o.instanceDir, { recursive: true });
    const tmp = `${this.stateFile()}.tmp`;

    try {
      await writeFile(tmp, JSON.stringify(body, null, 2) + "\n");
      await rename(tmp, this.stateFile());
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  private spawnFor(entryBase: EntryBase): Spawned {
    const { spawn: spawnPlain, spawnRestricted } = this.deps;
    const spawn = this.o.serviceIsAdmin && !entryBase.admin ? spawnRestricted : spawnPlain;
    if (!spawn) throw new Error("this node cannot start a restricted process");
    const args = ["remote-control", "--name", entryBase.name, ...argsWith(this.o.claudeRcArgs, entryBase.settings)];
    const env = this.controlEnv(entryBase);

    return spawn(this.o.claudeBin, args, {
      cwd: entryBase.path,
      logFile: this.logFile(entryBase.id),
      ...(env ? { env } : {}),
    });
  }

  /** The control pipe variables of an instance with SSH or sudo requests on. Undefined for any other instance. */
  private controlEnv(entryBase: EntryBase): Record<string, string> | undefined {
    const { sshRequests, sudoRequests } = entryBase.settings;
    if (!sshRequests && !sudoRequests) return undefined;
    return this.o.sshEnv?.(entryBase.id, { ssh: sshRequests, sudo: sudoRequests });
  }

  private wait(entry: Entry): Promise<void> {
    if (entry.skipWait) {
      entry.skipWait = false;
      return Promise.resolve();
    }

    return Promise.race([
      this.deps.sleep(this.deps.restartDelayMs),
      new Promise<void>((resolve) => {
        entry.wake = resolve;
      }),
    ]);
  }

  private started(entry: Entry): void {
    const onStart = entry.onStart;
    entry.onStart = undefined;
    onStart?.();
  }

  /** Keeps one instance running until it is stopped: starts it again after an exit, like `Restart=always`. */
  private async supervise(entry: Entry, first?: Spawned): Promise<void> {
    try {
      await this.superviseLoop(entry, first);
    } finally {
      entry.ended = true;
      this.started(entry);
    }
  }

  private async superviseLoop(entry: Entry, first?: Spawned): Promise<void> {
    let proc = first;
    // A function, so that TypeScript does not narrow `entry.stopping`: a stop call sets it during an await.
    const isStopping = () => entry.stopping;

    while (!entry.stopping) {
      if (!proc) {
        const next = await this.spawnNext(entry);
        if (next === "stop") return;
        if (next === "retry") continue;
        proc = next;
      }

      await this.runProcess(entry, proc);
      proc = undefined;
      if (isStopping()) break;
      entry.state = "activating";
      entry.startedAt = null;
      await this.wait(entry);
    }
  }

  /**
   * Starts the next process of the entry. "stop" ends the supervisor: a restricted token that cannot be made is
   * permanent, because trying again cannot help and there is no fallback to the full token. "retry" means that the start
   * failed and the restart delay has passed.
   */
  private async spawnNext(entry: Entry): Promise<Spawned | "stop" | "retry"> {
    entry.skipWait = false;

    try {
      return this.spawnFor(entry);
    } catch (err) {
      const permanent = err instanceof RestrictedTokenError;
      const what = permanent ? "cannot start claude with a restricted token" : "cannot start claude";
      console.error(`instance ${entry.id}: ${what}: ${messageOf(err)}`);
      entry.state = "failed";
      entry.startedAt = null;
      entry.lastExit = undefined;
      if (permanent) return "stop";
      this.started(entry);
      await this.wait(entry);
      return "retry";
    }
  }

  /** Marks the entry active while `proc` runs, and keeps its exit code. */
  private async runProcess(entry: Entry, proc: Spawned): Promise<void> {
    entry.proc = proc;
    entry.state = "active";
    entry.startedAt = this.deps.now().toISOString();
    entry.lastExit = undefined;
    this.started(entry);
    const code = await proc.exited.catch(() => null);
    entry.lastExit = { code };
    entry.proc = undefined;
  }

  private track(base: EntryBase, first?: Spawned): Entry {
    const entry: Entry = { ...base, state: "activating", startedAt: null, stopping: false, done: Promise.resolve() };
    this.entries.set(entry.id, entry);
    entry.done = this.supervise(entry, first);
    return entry;
  }

  /** If the settings ask for worktree and the folder is not a git repository, this throws 400. */
  private async checkWorktree(spawnMode: SpawnMode | undefined, real: string): Promise<void> {
    if (spawnMode === "worktree" && (await this.deps.repoKind(real)) === undefined) {
      throw new HttpError(400, "the worktree mode needs a git repository");
    }
  }

  async start(input: {
    path: string;
    name?: string;
    user?: string;
    addTrust?: boolean;
    settings?: SettingsPatch;
  }): Promise<Instance> {
    const base = await this.planStart(input);
    if (this.deps.guard.isBusy(base.id) || this.entries.has(base.id)) throw this.conflict(base);
    const release = this.deps.guard.begin(base.id);

    try {
      // One folder, one instance: the duplicate check comes before trust, so a 409 never changes trust.
      await this.ensureTrusted(base, input.addTrust);
      return await this.launch(base);
    } finally {
      release();
    }
  }

  /** Checks the input of `start` and works out the folder, the id, the name, the user and the settings. */
  private async planStart(input: {
    path: string;
    name?: string;
    user?: string;
    settings?: SettingsPatch;
  }): Promise<EntryBase> {
    if (input.name !== undefined && !isValidName(input.name)) throw new HttpError(400, "invalid name");
    if (input.settings !== undefined && !isValidPatch(input.settings)) throw new HttpError(400, "invalid settings");
    await refuseControlRequests(input.settings, this.o);
    const real = await this.deps.resolvePath(input.path, this.o.roots);
    const admin = this.checkUser(input.user);
    // The operator list gives the defaults. The check uses the value that the process really gets.
    const settings: InstanceSettings = {
      ...settingsFromArgs(this.o.claudeRcArgs),
      ...definedFields(input.settings ?? {}),
    };
    await this.checkWorktree(settings.spawnMode, real);
    const name = input.name ?? defaultName(this.o, real);
    return { id: instanceId(real), path: real, name, admin, settings };
  }

  /** The user that an instance shows: the service account, or its `(admin)` entry on an administrator service. */
  private userLabel(admin: boolean): string {
    return admin ? this.adminName() : this.o.serviceUser;
  }

  /** The 409 for a folder that has an instance or is just getting one. */
  private conflict(base: EntryBase): HttpError {
    const existing = this.entries.get(base.id);
    const inst: Instance = existing
      ? this.describe(existing)
      : {
          id: base.id,
          path: base.path,
          name: base.name,
          state: "activating",
          startedAt: null,
          settings: base.settings,
          ...(this.o.serviceIsAdmin ? { user: this.userLabel(base.admin) } : {}),
        };
    return new HttpError(409, "instance already exists", { instance: inst });
  }

  /** Makes sure that the folder is trusted, or throws 428 when it is not and `addTrust` is not set. */
  private async ensureTrusted(base: EntryBase, addTrust: boolean | undefined): Promise<void> {
    const isTrusted = await this.deps.trust.checker(this.o.serviceHome);
    if (await isTrusted(base.path)) return;

    if (!addTrust) {
      throw new HttpError(428, `folder is not trusted for ${this.o.serviceUser}`, {
        code: "untrusted",
        user: this.userLabel(base.admin),
        path: base.path,
      });
    }

    // The trust is kept on purpose if a later step fails: the person asked to trust this folder.
    await this.deps.trust.add({ home: this.o.serviceHome }, base.path);
  }

  /** Starts the process, tracks it and saves the list. When the list cannot be saved, the process ends again. */
  private async launch(base: EntryBase): Promise<Instance> {
    let proc: Spawned;

    try {
      proc = this.spawnFor(base);
    } catch (error) {
      throw new HttpError(500, `failed to start claude: ${messageOf(error)}`);
    }

    const entry = this.track(base, proc);

    try {
      await this.persist();
    } catch (err) {
      // Nothing may run that the state file does not list: undo the start.
      entry.stopping = true;
      this.entries.delete(base.id);
      await this.deps.killTree(proc.pid).catch(() => {});
      throw new HttpError(500, `failed to save the instance list: ${messageOf(err)}`);
    }

    return this.describe(entry);
  }

  private requireEntry(id: string): Entry {
    const entry = typeof id === "string" && ID_RE.test(id) ? this.entries.get(id) : undefined;
    if (!entry) throw new HttpError(404, "instance not found");
    return entry;
  }

  claudeHome(id: string): Promise<{ path: string; home: string; claudeBin: string; scope: "system" }> {
    try {
      return Promise.resolve({
        path: this.requireEntry(id).path,
        home: this.o.serviceHome,
        claudeBin: this.o.claudeBin,
        scope: "system",
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Trusts `absPath` for the service account. A no-op for a trusted folder. */
  async trustInstanceFolder(id: string, absPath: string): Promise<void> {
    const home = await this.claudeHome(id);
    const isTrusted = await this.deps.trust.checker(home.home);
    if (await isTrusted(absPath)) return;
    await this.deps.trust.add({ home: home.home }, absPath);
  }

  /** The runner for background commands. On an admin service it always uses the restricted token. */
  backgroundRunner(): ClaudeRun {
    const spawn = this.o.serviceIsAdmin ? this.deps.spawnRestricted : this.deps.spawn;
    if (!spawn) throw new Error("this node cannot start a restricted process");
    return winRunner({
      spawn,
      killTree: this.deps.killTree,
      claudeBin: this.o.claudeBin,
      logDir: join(this.o.instanceDir, "bg-logs"),
    });
  }

  /** The account that owns the session processes: the service account. A live process of anyone else is never killed. */
  backgroundOwner(): string {
    return this.o.serviceUser;
  }

  async stop(id: string): Promise<void> {
    this.deps.guard.requireIdle(id);
    const entry = this.requireEntry(id);
    const release = this.deps.guard.begin(id);

    try {
      entry.stopping = true;
      entry.wake?.();

      if (entry.proc) {
        try {
          await this.endTree(entry.proc);
        } catch (err) {
          entry.stopping = false; // still running: the supervisor goes on
          throw new HttpError(500, `failed to stop ${id}: ${messageOf(err)}`);
        }
      }

      await entry.done;
      this.entries.delete(id);

      try {
        await this.persist();
      } catch (err) {
        throw new HttpError(500, `failed to save the instance list: ${messageOf(err)}`);
      }
    } finally {
      release();
    }
  }

  /**
   * Ends a process and its children. taskkill /T also reports an error when a child ended on its own during the kill,
   * so after an error the process itself decides: if it ends within the grace time, the kill worked.
   */
  private async endTree(proc: Spawned): Promise<void> {
    try {
      await this.deps.killTree(proc.pid);
    } catch (err) {
      const ended = await Promise.race([
        proc.exited.then(() => true),
        this.deps.sleep(KILL_GRACE_MS).then(() => false),
      ]);
      if (!ended) throw err;
    }
  }

  /**
   * Ends the process tree and lets the supervisor start a new process at once, with the settings of the entry.
   * Resolves when the supervisor has tried that start. Does nothing for an entry that stops.
   */
  private async respawnNow(entry: Entry): Promise<void> {
    if (entry.stopping) return;
    const started = new Promise<void>((resolve) => {
      entry.onStart = resolve;
    });
    entry.skipWait = true;

    if (entry.ended) {
      entry.ended = false;
      entry.done = this.supervise(entry);
    } else if (entry.proc) {
      try {
        await this.endTree(entry.proc);
      } catch (err) {
        entry.skipWait = false;
        entry.onStart = undefined;
        throw err;
      }
    } else {
      entry.wake?.();
    }

    // A process that does not end must not hold the change forever.
    const late = await Promise.race([started.then(() => false), this.deps.sleep(SETTLE_MS).then(() => true)]);

    if (late) {
      entry.skipWait = false;
      entry.onStart = undefined;
      throw new Error("the process did not start again in time");
    }
  }

  async restart(id: string, addTrust?: boolean): Promise<void> {
    this.deps.guard.requireIdle(id);
    const entry = this.requireEntry(id);
    const release = this.deps.guard.begin(id);

    try {
      // Before the kill, so that a refused restart leaves the old process alone.
      await this.ensureTrusted(entry, addTrust);
      await this.respawnOrFail(entry);
    } finally {
      release();
    }
  }

  private async respawnOrFail(entry: Entry): Promise<void> {
    try {
      await this.respawnNow(entry);
    } catch (err) {
      throw new HttpError(500, `failed to restart ${entry.id}: ${messageOf(err)}`);
    }
  }

  private async logSize(id: string): Promise<number> {
    try {
      return (await stat(this.logFile(id))).size;
    } catch {
      return 0;
    }
  }

  /** The log text that was written after `from`, at most the last `MAX_LOG_READ` bytes of it. */
  private async logSince(id: string, from: number): Promise<string> {
    const size = await this.logSize(id);
    if (size <= from) return "";
    const start = Math.max(from, size - MAX_LOG_READ);
    const fh = await open(this.logFile(id), "r");

    try {
      const buf = Buffer.alloc(size - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      return buf.toString("utf8", 0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  /**
   * One look at the instance for the wait after a change. A running process is up. A last exit with code 69 is refused.
   * The text "already served" in the log since the change is refused too. Everything else is down.
   */
  private async probe(entry: Entry, logFrom: number): Promise<ProbeResult> {
    if (entry.stopping) return "down";
    if (entry.state === "active") return "up";
    if (entry.lastExit?.code === REFUSED_EXIT_CODE) return "refused";
    if ((await this.logSince(entry.id, logFrom)).includes(REFUSED_TEXT)) return "refused";
    return "down";
  }

  async update(id: string, patch: SettingsPatch): Promise<UpdateResult> {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new HttpError(404, "instance not found");
    // The guard answers before the first await, so two calls at the same time cannot both pass. While the change runs,
    // stop, restart and start of this folder get 409.
    const release = this.deps.guard.beginChange(id);

    try {
      return await this.changeSettings(id, patch);
    } finally {
      release();
    }
  }

  /** The change of one instance. The caller holds the change lock and the in-flight mark of the id. */
  private async changeSettings(id: string, patch: SettingsPatch): Promise<UpdateResult> {
    if (!isValidPatch(patch)) throw new HttpError(400, "invalid settings");
    await refuseControlRequests(patch, this.o);
    const entry = this.requireEntry(id);
    const previous: InstanceSettings = { ...entry.settings };
    const next: InstanceSettings = { ...previous, ...definedFields(patch) };
    // Windows has no pause, so a change is always applied.
    if (sameSettings(previous, next)) return { instance: this.describe(entry), previous, applied: true };
    await this.checkWorktree(patch.spawnMode, entry.path);

    const logFrom = await this.logSize(id);
    entry.settings = next;

    try {
      await this.persist();
    } catch (err) {
      entry.settings = previous;
      throw new HttpError(500, `failed to save the instance list: ${messageOf(err)}`);
    }

    const rollout = await this.restartAndSettle(entry, logFrom);
    if (!rollout.failure) return { instance: this.describe(entry), previous, applied: true };
    return this.undoSettings(entry, previous, { restarted: rollout.restarted, failure: rollout.failure });
  }

  /** Starts a new process with the new settings and waits until it settles. `restarted` is false when the old process may still run. */
  private async restartAndSettle(
    entry: Entry,
    logFrom: number,
  ): Promise<{ restarted: boolean; failure: SettingsFailure | undefined }> {
    try {
      await this.respawnNow(entry);
    } catch (err) {
      // The old process may still run with the old settings. Then only the record goes back.
      return {
        restarted: entry.proc === undefined,
        failure: { code: "settings_failed", reason: `failed to restart ${entry.id}: ${messageOf(err)}` },
      };
    }

    const settled = await waitSettled(() => this.probe(entry, logFrom), {
      timeoutMs: SETTLE_MS,
      intervalMs: PROBE_INTERVAL_MS,
      sleep: this.deps.sleep,
    });
    if (settled === "ok") return { restarted: true, failure: undefined };

    return {
      restarted: true,
      failure: {
        code: settled === "refused" ? "settings_refused" : "settings_failed",
        reason: settleReason(settled),
      },
    };
  }

  /** The old record comes back, and a new process starts with the old settings. It always throws: 409, or 500 when the undo fails. */
  private async undoSettings(
    entry: Entry,
    previous: InstanceSettings,
    outcome: { restarted: boolean; failure: SettingsFailure },
  ): Promise<never> {
    const { restarted, failure } = outcome;
    const undoFailed = (why: string) =>
      new HttpError(500, `${failure.reason}. The undo also failed: ${why}`, { code: "undo_failed" });
    entry.settings = previous;
    let saveError: unknown;

    try {
      await this.persist();
    } catch (err) {
      saveError = err;
    }

    if (restarted) {
      try {
        await this.respawnNow(entry);
      } catch (err) {
        throw undoFailed(`failed to restart ${entry.id}: ${messageOf(err)}`);
      }
    }

    if (saveError !== undefined)
      throw undoFailed(
        `failed to save the instance list: ${saveError instanceof Error ? saveError.message : JSON.stringify(saveError)}`,
      );
    throw new HttpError(409, failure.reason, { code: failure.code, settings: previous });
  }

  async logs(id: string, lines: number): Promise<string> {
    this.requireEntry(id);
    const lineCount = Math.min(500, Math.max(1, Math.trunc(Number.isFinite(lines) ? lines : 100)));
    const file = this.logFile(id);
    let size: number;

    try {
      size = (await stat(file)).size;
    } catch {
      return "";
    }

    const start = Math.max(0, size - MAX_LOG_READ);
    const fh = await open(file, "r");
    let text: string;

    try {
      const buf = Buffer.alloc(size - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      text = buf.toString("utf8", 0, bytesRead);
    } finally {
      await fh.close();
    }

    // A read that starts inside the file begins with a partial line: drop it.
    const all = text.split(/\r?\n/);
    if (start > 0) all.shift();
    if (all[all.length - 1] === "") all.pop();
    const out = all.slice(-lineCount).join("\n");
    return out ? out + "\n" : "";
  }

  /** Starts again what the state file lists. Call once at start-up. Returns how many instances started. */
  async restore(): Promise<number> {
    const list = await this.readStateList();
    // A record from before settings existed reads as the current default list of the node (claude_rc_args).
    // That can differ from what the old process ran with, for example on a node that used the built-in list.
    const defaults = settingsFromArgs(this.o.claudeRcArgs);
    let total = 0;

    for (const item of list) {
      if (await this.restoreOne(item, defaults)) total++;
    }

    return total;
  }

  /** The records of the state file. A missing file is an empty list. Another failure is a line, and an empty list. */
  private async readStateList(): Promise<unknown[]> {
    try {
      return recordsOf(JSON.parse(await readFile(this.stateFile(), "utf8")));
    } catch (caught) {
      if ((caught as NodeJS.ErrnoException).code !== "ENOENT")
        console.error(`cannot read ${this.stateFile()}: ${messageOf(caught)}`);
      return [];
    }
  }

  /** Tracks the instance of one record of the state file. False when the record is skipped. */
  private async restoreOne(item: unknown, defaults: InstanceSettings): Promise<boolean> {
    const record = parseStateRecord(item);

    if (!record) {
      console.error("skipping an invalid entry in the instance list");
      return false;
    }

    let real: string;

    try {
      real = await this.deps.resolvePath(record.path, this.o.roots);
    } catch {
      console.error(`skipping instance ${record.id}: ${record.path} is gone or outside the allowed roots`);
      return false;
    }

    if (instanceId(real) !== record.id || this.entries.has(record.id)) return false;

    this.track({
      id: record.id,
      path: real,
      name: record.name,
      admin: this.o.serviceIsAdmin === true && record.admin === true,
      settings: restoredSettings(record, defaults),
    });
    return true;
  }

  /** Ends every instance and waits for the supervisors. The state file is kept, so `restore()` brings them back. */
  async close(): Promise<void> {
    const all = [...this.entries.values()];

    for (const entry of all) {
      entry.stopping = true;
      entry.wake?.();
    }

    await Promise.all(all.flatMap((entry) => (entry.proc ? [this.deps.killTree(entry.proc.pid).catch(() => {})] : [])));
    await Promise.all(all.map((entry) => entry.done));
  }
}
