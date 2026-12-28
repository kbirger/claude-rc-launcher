import { access, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../../config";
import {
  OperationGuard,
  defaultName,
  instanceId,
  isValidName,
  isValidPatch,
  REFUSED_EXIT_CODE,
  repoKind,
  runAsPolicyFor,
  sameSettings,
  settingsFromArgs,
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
  TrustCheck,
  TrustStore,
  UpdateResult,
  UsersInfo,
} from "../../instances";
import { asUser } from "../../shared/asuser";
import type { Identity } from "../../shared/asuser";
import { HttpError } from "../../shared/HttpError";
import { KeyedQueue } from "../../shared/KeyedQueue";
import type { Runner } from "../../shared/runner";
import type { UserDirectory } from "../../shared/users";
import { switchedIdentity } from "./asuser";
import { daemonUnitName, parseDaemonOrigin, renderDaemonUnit } from "./daemonunit";
import { instanceMemory, procMemoryReads } from "./memory";
import type { MemoryReads } from "./memory";
import {
  defaultRunAs,
  isNodeAccount,
  parseManaged,
  parseUnitSettings,
  parseUnitUser,
  renderUnit,
  runAsFor,
  SSH_RUN_DIR,
  unitAgentLine,
  unitName,
} from "./unit";
import type { RunAs } from "./unit";
import { UnitReplacement } from "./UnitReplacement";
import type { UnitControl } from "./UnitReplacement";

/** The user an instance runs as: its unit values, and where its trust file lives. */
interface Target {
  runAs: RunAs;
  uid?: number;
  gid?: number;
  isDefault: boolean;
}

/**
 * The parts of the machine. `users`, `trust` and `isRoot` are required: `linuxMachine` in wiring.ts gives them. Each
 * other part has a plain fallback.
 */
export interface LinuxInstancesDeps {
  users: UserDirectory;
  trust: TrustStore;
  /** Default: `isRoot()`. */
  canSwitchUser?: boolean;
  isRoot: () => boolean;
  repoKind?: (dir: string) => Promise<RepoKind | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  memoryReads?: MemoryReads;
  /** One operation at a time for each instance. It remembers the user of a start. */
  guard?: OperationGuard<string>;
  /** Which accounts the request in progress may run as. Default: the ceiling of `cfg`, with no person list. */
  runAs?: RunAsCheck;
  /** The top folder of the control sockets that the units name. Default: `/run/claude-rc-ssh`. */
  sshDir?: string;
  /** The uid of the node process. Default: that of this process. */
  ownUid?: () => number | undefined;
}

/** The root check, and whether an instance can run as another user. A user-scope unit has no User= line, so it never can. */
function userSwitchDeps(cfg: Config, deps: LinuxInstancesDeps) {
  return {
    isRoot: deps.isRoot,
    ownUid: deps.ownUid ?? (() => process.getuid?.()),
    canSwitchUser: cfg.scope === "system" && (deps.canSwitchUser ?? deps.isRoot()),
  };
}

/** The deps, with the plain fallback for each optional one that is missing. */
function resolveDeps(cfg: Config, deps: LinuxInstancesDeps) {
  return {
    now: deps.now ?? Date.now,
    memoryReads: deps.memoryReads ?? procMemoryReads,
    guard: deps.guard ?? new OperationGuard<string>(),
    repoKind: deps.repoKind ?? repoKind,
    runAs: deps.runAs ?? runAsPolicyFor(cfg, () => undefined),
    sleep: deps.sleep,
    sshDir: deps.sshDir ?? SSH_RUN_DIR,
    users: deps.users,
    trust: deps.trust,
    ...userSwitchDeps(cfg, deps),
  };
}

/** The 400 checks of the input of `start`. */
function checkStartInput(input: { name?: string; settings?: SettingsPatch }): void {
  if (input.name !== undefined && !isValidName(input.name)) throw new HttpError(400, "invalid name");
  if (input.settings !== undefined && !isValidPatch(input.settings)) throw new HttpError(400, "invalid settings");
}

/** What `start` works out before it takes the in-flight mark: the folder, the id, the name, the user and the settings. */
interface StartPlan {
  real: string;
  id: string;
  name: string;
  target: Target;
  unitUser: string | undefined;
  settings: InstanceSettings | undefined;
}

/** The answer of `ensureDaemon`: the daemon answers, or the status that the route gives and a reason. */
type DaemonResult = { ok: true } | { ok: false; status: 501 | 502; error: string };

const DAEMON_NOT_STARTED: DaemonResult = { ok: false, status: 502, error: "The daemon unit did not start." };

const ID_RE = /^[0-9a-f]{12}$/;
/** The limit for each systemctl and loginctl call of ensureDaemon. */
const DAEMON_COMMAND_TIMEOUT_MS = 10_000;
const UNIT_FILE_RE = /^claude-rc-([0-9a-f]{12})\.service$/;
/** The file name that `daemonUnitName` gives, with the user. */
const DAEMON_UNIT_FILE_RE = /^claude-rc-daemon-(.+)\.service$/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nameFromUnit(content: string): string {
  const match = /^ExecStart=.*?\s--name\s+("(?:[^"\\]|\\.)*"|\S+)/m.exec(content);
  if (!match) return "";
  const rawName = match[1];
  return rawName.startsWith('"') ? rawName.slice(1, -1).replace(/\\(.)/g, "$1") : rawName;
}

/** Parse the `Key=value` lines of `systemctl show`. */
function showValues(stdout: string): Record<string, string> {
  const kv: Record<string, string> = {};

  for (const line of stdout.split("\n")) {
    const position = line.indexOf("=");
    if (position > 0) kv[line.slice(0, position)] = line.slice(position + 1).trim();
  }

  return kv;
}

/** Only the fields of the patch that have a value. */
function definedFields(settingsPatch: SettingsPatch): SettingsPatch {
  const out: SettingsPatch = {};
  if (settingsPatch.createSession !== undefined) out.createSession = settingsPatch.createSession;
  if (settingsPatch.spawnMode !== undefined) out.spawnMode = settingsPatch.spawnMode;
  if (settingsPatch.sshRequests !== undefined) out.sshRequests = settingsPatch.sshRequests;
  if (settingsPatch.sudoRequests !== undefined) out.sudoRequests = settingsPatch.sudoRequests;
  return out;
}

/** systemd `--timestamp=unix` prints `@<seconds>`; empty/`@0`/garbage -> null. */
function parseUnixTimestamp(text: string | undefined): string | null {
  const match = /^@([0-9]+)$/.exec(text ?? "");
  if (!match) return null;
  const secs = Number(match[1]);
  if (!(secs > 0)) return null;
  const date = new Date(secs * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const MEMORY_SHOW_TIMEOUT_MS = 2000;

/** The unit text for the arguments. A value that the unit cannot hold is 400. */
function renderUnitOrRefuse(...args: Parameters<typeof renderUnit>): string {
  try {
    return renderUnit(...args);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "invalid unit");
  }
}

export class LinuxInstances implements Instances {
  /** In-flight ids, with the user of an in-flight start when known (for the 409 message). */
  private guard: OperationGuard<string>;
  private userDir: UserDirectory;
  private trust: TrustStore;
  private canSwitchUser: boolean;
  private isRoot: () => boolean;
  /** The last ensureDaemon run per daemon unit file. A new run waits for it. */
  private daemonQueue = new KeyedQueue();
  private repoKind: (dir: string) => Promise<RepoKind | undefined>;
  private sleep?: (ms: number) => Promise<void>;
  private now: () => number;
  private memoryReads: MemoryReads;
  private runAs: RunAsCheck;
  private sshDir: string;
  private ownUid: () => number | undefined;

  constructor(
    private cfg: Config,
    private run: Runner,
    private resolvePath: (path: string, roots: string[]) => Promise<string>,
    deps: LinuxInstancesDeps,
  ) {
    const resolved = resolveDeps(cfg, deps);
    this.now = resolved.now;
    this.memoryReads = resolved.memoryReads;
    this.guard = resolved.guard;
    this.repoKind = resolved.repoKind;
    this.sleep = resolved.sleep;
    this.userDir = resolved.users;
    this.trust = resolved.trust;
    this.isRoot = resolved.isRoot;
    this.canSwitchUser = resolved.canSwitchUser;
    this.runAs = resolved.runAs;
    this.sshDir = resolved.sshDir;
    this.ownUid = resolved.ownUid;
  }

  /**
   * The target of a `user` that a request names (or leaves out, for the service user), after the run-as policy. Every
   * entry point that runs something new as a user goes through here; an existing instance keeps its own user.
   */
  private async requestedTarget(user?: string): Promise<Target> {
    this.runAs.check(user ?? this.cfg.serviceUser);
    return this.target(user);
  }

  /** The one check for a `user` field: the service user, or (when allowed) a valid passwd user. */
  private async target(user?: string): Promise<Target> {
    if (user === undefined || user === this.cfg.serviceUser) return { runAs: defaultRunAs(this.cfg), isDefault: true };
    if (!this.canSwitchUser) throw new HttpError(400, "this host cannot run instances as another user");
    const systemUser = typeof user === "string" ? await this.userDir.get(user) : undefined;
    if (!systemUser) throw new HttpError(400, "unknown user");

    try {
      return { runAs: runAsFor(this.cfg, systemUser), uid: systemUser.uid, gid: systemUser.gid, isDefault: false };
    } catch {
      throw new HttpError(400, "unknown user");
    }
  }

  /** The home, PATH and uid/gid to run a command as `user` (rejects an unknown user like `start`). */
  async identityFor(user?: string): Promise<Identity> {
    const target = await this.requestedTarget(user);
    const base = { home: target.runAs.home, path: target.runAs.path };
    if (target.uid === undefined || target.gid === undefined) return base;
    return switchedIdentity(base, target.uid, target.gid);
  }

  async users(): Promise<UsersInfo> {
    const def = this.cfg.serviceUser;
    if (!this.canSwitchUser) return { selectable: false, default: def, users: [{ name: def }] };
    const names = (await this.userDir.list()).map((systemUser) => systemUser.name);
    if (!names.includes(def)) names.unshift(def);
    const allowed = names.filter((name) => this.runAs.allows(name));
    return { selectable: allowed.length > 1, default: def, users: allowed.map((name) => ({ name })) };
  }

  /**
   * The owner of a folder made for `user`, checked as `start` checks it.
   * undefined means "use the existing dirOwner" (no user, or the service user).
   */
  async dirOwnerFor(user?: string): Promise<{ uid: number; gid: number } | undefined> {
    if (user === undefined) return undefined;
    const target = await this.requestedTarget(user);
    if (target.isDefault || target.uid === undefined || target.gid === undefined) return undefined;
    return { uid: target.uid, gid: target.gid };
  }

  async trustFilter(user?: string): Promise<TrustCheck> {
    const target = await this.requestedTarget(user);
    return this.trust.checker(target.runAs.home);
  }

  /** The ids that own the run-as user's `.claude.json`. The default user is looked up raw: a service account fails the list rules. */
  private async trustIds(options: {
    isDefault: boolean;
    uid?: number;
    gid?: number;
  }): Promise<{ uid?: number; gid?: number }> {
    if (!options.isDefault) return { uid: options.uid, gid: options.gid };
    const systemUser = await this.userDir.lookup(this.cfg.serviceUser);
    return { uid: systemUser?.uid, gid: systemUser?.gid };
  }

  /** Adds `absPath` to the trust list of the run-as user for `user`. A no-op if the folder is already trusted. */
  async trustFolder(user: string | undefined, absPath: string): Promise<void> {
    const target = await this.requestedTarget(user);
    const isTrusted = await this.trust.checker(target.runAs.home);
    if (await isTrusted(absPath)) return;
    const { uid, gid } = await this.trustIds(target);
    await this.trust.add({ home: target.runAs.home, uid, gid }, absPath);
  }

  /** Trusts `absPath` for the user of the instance, as `trustFolder` does for a user. A no-op for a trusted folder. */
  async trustInstanceFolder(id: string, absPath: string): Promise<void> {
    const home = await this.claudeHome(id);
    const isTrusted = await this.trust.checker(home.home);
    if (await isTrusted(absPath)) return;
    const target = await this.target(home.user);
    const { uid, gid } = await this.trustIds(target);
    await this.trust.add({ home: home.home, uid, gid }, absPath);
  }

  /**
   * Makes sure that the persistent daemon unit of the user exists, runs, and has made the foreground daemon answer.
   * The unit file is written when it is missing or differs from the rendered unit. `start` runs on every call, so that a
   * stopped unit comes back. One run at a time per unit file: two runs could both see no file, and the cleanup of one
   * could remove the file that the other had just enabled.
   */
  async ensureDaemon(user?: string): Promise<{ ok: true } | { ok: false; status: 501 | 502; error: string }> {
    const target = await this.target(user);
    const file = join(this.cfg.unitDir, daemonUnitName(target.runAs.user));
    return this.daemonQueue.run(file, () => this.ensureDaemonOnce(target, file));
  }

  /**
   * Rewrites each daemon unit file that exists and differs from the unit that `ensureDaemon` would write today, then runs
   * one daemon-reload. It never creates a unit and never starts, stops or restarts one: a running daemon keeps running.
   * systemd uses the new text at the next start of the unit, and the next `ensureDaemon` restarts a daemon that started
   * before the file was written. Only the unit of the service user or of the user of an
   * instance is refreshed. It never throws: each failure is one line to `log`.
   */
  async refreshDaemonUnits(log: (line: string) => void): Promise<void> {
    // A system-scope node that is not root cannot write these units. A user-scope node writes its own unit folder, where
    // only the daemon unit of its account can be (its instance units have no User= line).
    if (this.cfg.scope === "system" && !this.isRoot()) return;
    const files = await this.readUnitFolder("daemon units", log);
    const daemonFiles = files.filter((file) => DAEMON_UNIT_FILE_RE.test(file)).sort();
    if (daemonFiles.length === 0) return;
    const users = await this.usersWithDaemonUnit(files);
    let changed = false;

    for (const file of daemonFiles) {
      if (await this.refreshDaemonUnitFile(file, users, log)) changed = true;
    }

    if (changed) await this.reloadAfterRefresh("daemon units", log);
  }

  /**
   * Renders the unit of each instance with SSH requests on again, as a settings change does, when the line of its SSH
   * agent is missing or differs. Then it runs one daemon-reload. It never starts, stops or restarts an instance: the
   * new text counts at the next restart. A busy instance waits for the next start of the node. It never throws: each
   * failure is one line to `log`.
   */
  async refreshInstanceUnits(log: (line: string) => void): Promise<void> {
    if (this.cfg.scope === "system" && !this.isRoot()) return;
    let changed = false;

    for (const unit of await this.managedUnits(await this.readUnitFolder("instance units", log))) {
      try {
        if (await this.refreshInstanceUnit(unit)) changed = true;
      } catch (error) {
        log(`instance unit ${unitName(unit.id)}: not refreshed: ${messageOf(error)}`);
      }
    }

    if (changed) await this.reloadAfterRefresh("instance units", log);
  }

  /** Takes the lock only for a unit that needs a change, and looks again under it. True when it wrote the file. */
  private async refreshInstanceUnit({ id, content }: { id: string; content: string }): Promise<boolean> {
    if ((await this.withAgentLine(content)) === undefined) return false;
    const release = this.guard.beginChange(id);

    try {
      const next = await this.withAgentLine((await this.readManagedUnit(id)).content);
      if (next === undefined) return false;
      await this.replaceFile(this.file(id), next);
      return true;
    } finally {
      release();
    }
  }

  /** The unit rendered again, or undefined when SSH requests are off or the line of the agent is right. */
  private async withAgentLine(old: string): Promise<string | undefined> {
    const settings = parseUnitSettings(old);
    if (!settings.sshRequests) return undefined;
    const content = await this.renderAgain(old, settings);
    return unitAgentLine(content) === unitAgentLine(old) ? undefined : content;
  }

  /** The text that a managed unit gets today with these settings. It keeps the folder, the name and the user. */
  private async renderAgain(old: string, settings: InstanceSettings): Promise<string> {
    const target = await this.target(parseUnitUser(old) ?? undefined);
    return this.renderFor(target, { path: parseManaged(old)?.path ?? "", name: nameFromUnit(old), settings });
  }

  private async renderFor(
    target: Target,
    { path, name, settings }: { path: string; name: string; settings: InstanceSettings | undefined },
  ): Promise<string> {
    const { uid } = await this.trustIds(target);
    return renderUnitOrRefuse(this.cfg, path, name, {
      runAs: target.runAs,
      settings,
      sshDir: this.sshDir,
      sameAccount: isNodeAccount(this.cfg, uid, this.ownUid()),
    });
  }

  /**
   * The names in the unit folder. Empty when it cannot be read: a missing folder is silent, any other failure is a line.
   * `what` names the units in that line.
   */
  private async readUnitFolder(what: string, log: (line: string) => void): Promise<string[]> {
    try {
      return await readdir(this.cfg.unitDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        log(`${what}: cannot read ${this.cfg.unitDir}: ${messageOf(error)}`);
      return [];
    }
  }

  /** The service user and the user of each instance unit among `files`. Only their daemon units are refreshed. */
  private async usersWithDaemonUnit(files: string[]): Promise<Set<string>> {
    const users = new Set([this.cfg.serviceUser]);
    for (const unit of await this.managedUnits(files)) users.add(parseUnitUser(unit.content) ?? this.cfg.serviceUser);
    return users;
  }

  /** Refreshes one daemon unit file, or says why it is left alone. True when it wrote the file. It never throws. */
  private async refreshDaemonUnitFile(file: string, users: Set<string>, log: (line: string) => void): Promise<boolean> {
    const user = DAEMON_UNIT_FILE_RE.exec(file)?.[1] ?? "";

    if (!users.has(user)) {
      log(
        `daemon unit ${file}: left as it is, because ${user} is not the service user or the user of an instance. ` +
          `To keep it, start a background session in an instance of ${user}, and the node rewrites the unit. ` +
          `If nobody needs it, run systemctl disable --now ${file}, then delete ${join(this.cfg.unitDir, file)}.`,
      );
      return false;
    }

    try {
      return await this.refreshDaemonUnit(user);
    } catch (error) {
      log(`daemon unit ${file}: cannot refresh: ${messageOf(error)}`);
      return false;
    }
  }

  private async reloadAfterRefresh(what: string, log: (line: string) => void): Promise<void> {
    try {
      const reloaded = await this.sysctl(["daemon-reload"], { timeoutMs: DAEMON_COMMAND_TIMEOUT_MS });
      if (reloaded.code !== 0)
        log(`${what}: daemon-reload failed: ${reloaded.stderr.trim() || `exit ${reloaded.code}`}`);
    } catch (error) {
      log(`${what}: daemon-reload failed: ${messageOf(error)}`);
    }
  }

  /** Rewrites the daemon unit of the user when it exists and differs, as `ensureDaemon` would. True when it wrote it. */
  private async refreshDaemonUnit(user: string): Promise<boolean> {
    const target = await this.target(user);
    const file = join(this.cfg.unitDir, daemonUnitName(target.runAs.user));

    return this.daemonQueue.run(file, async () => {
      const { content, old } = await this.daemonUnitState(target.runAs, file);
      if (old === undefined || old === content) return false;
      await this.replaceFile(file, content);
      return true;
    });
  }

  /** The daemon unit text for the user today, and the text of the file now. `old` is undefined when there is no file. */
  private async daemonUnitState(runAs: RunAs, file: string): Promise<{ content: string; old: string | undefined }> {
    const content = renderDaemonUnit({ scope: this.cfg.scope, ...runAs });
    const old = await readFile(file, "utf8").catch(() => undefined);
    return { content, old };
  }

  private async ensureDaemonOnce(target: Target, file: string): Promise<DaemonResult> {
    const { runAs } = target;
    // A hung call must not hold the start lock past the wait of the hub.
    const timeout = { timeoutMs: DAEMON_COMMAND_TIMEOUT_MS };
    const lingerFailure = await this.lingerFailure(runAs.user, timeout);
    if (lingerFailure) return lingerFailure;
    const unit = daemonUnitName(runAs.user);
    const written = await this.writeDaemonUnit(runAs, file);
    if (!written) return DAEMON_NOT_STARTED;
    if (!(await this.applyDaemonUnit({ unit, file, ...written }, timeout))) return DAEMON_NOT_STARTED;
    const started = await this.sysctl(["start", unit], timeout);
    if (started.code !== 0) return DAEMON_NOT_STARTED;
    return this.waitForForegroundDaemon(target);
  }

  /** A user unit cannot run without a login, unless lingering is on for the user. Gives the failure when it is off. */
  private async lingerFailure(user: string, timeout: { timeoutMs: number }): Promise<DaemonResult | undefined> {
    if (this.cfg.scope !== "user") return undefined;
    const linger = await this.run("loginctl", ["show-user", user, "-p", "Linger"], timeout);
    if (/^Linger=yes$/m.test(linger.stdout)) return undefined;
    return {
      ok: false,
      status: 501,
      error: "Lingering is off for the instance user, so a user unit cannot run without a login.",
    };
  }

  /** Writes the daemon unit file when it is missing or differs. Gives the new text and the old one, or undefined on failure. */
  private async writeDaemonUnit(
    runAs: RunAs,
    file: string,
  ): Promise<{ content: string; old: string | undefined } | undefined> {
    try {
      const state = await this.daemonUnitState(runAs, file);
      if (state.old === undefined) await mkdir(this.cfg.unitDir, { recursive: true });
      // A temp file and a rename, so that systemd never reads half a unit.
      if (state.old !== state.content) await this.replaceFile(file, state.content);
      return state;
    } catch {
      return undefined;
    }
  }

  /** Makes systemd use the unit file: enables a new unit, restarts a changed or stale one. False when that fails. */
  private async applyDaemonUnit(
    change: { unit: string; file: string; content: string; old: string | undefined },
    timeout: { timeoutMs: number },
  ): Promise<boolean> {
    const { unit, file, content, old } = change;
    if (old === undefined) return this.enableNewDaemon(unit, file, timeout);

    if (old !== content || (await this.daemonIsStale(unit, file, timeout))) {
      return this.restartDaemon({ unit, file, content, old }, timeout);
    }

    return true;
  }

  private async enableNewDaemon(unit: string, file: string, timeout: { timeoutMs: number }): Promise<boolean> {
    const reloaded = await this.sysctl(["daemon-reload"], timeout);
    const enabled = reloaded.code === 0 ? await this.sysctl(["enable", "--now", unit], timeout) : reloaded;
    if (enabled.code === 0) return true;
    // Remove the file, so that the next call starts over and enables the unit.
    await unlink(file).catch(() => {});
    return false;
  }

  /**
   * A changed claude program, PATH or template, or a daemon that runs an older text of the file. The refresh at the
   * start of the node writes the file but never restarts, so this is where its text takes effect.
   * KillMode=process keeps the background sessions over the restart.
   */
  private async restartDaemon(
    change: { unit: string; file: string; content: string; old: string },
    timeout: { timeoutMs: number },
  ): Promise<boolean> {
    const { unit, file, content, old } = change;
    const reloaded = await this.sysctl(["daemon-reload"], timeout);
    const restarted = reloaded.code === 0 ? await this.sysctl(["restart", unit], timeout) : reloaded;
    if (restarted.code === 0) return true;
    // Put the old bytes back, so that the next call sees the difference and tries again. For a stale daemon the bytes
    // are the same, and the next call sees the same older start time and tries again.
    if (old !== content) await this.replaceFile(file, old).catch(() => {});
    return false;
  }

  /** Asks the daemon for its status until it answers as the foreground daemon, for at most 10 seconds. */
  private async waitForForegroundDaemon(target: Target): Promise<DaemonResult> {
    const { runAs } = target;
    const identity = await this.identityOf(target);
    const wrapped = asUser(identity, runAs.claudeBin, ["daemon", "status"]);
    const sleep = this.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = this.now() + 10_000;

    for (;;) {
      const left = deadline - this.now();
      if (left <= 0) break;
      const status = await this.run(wrapped.cmd, wrapped.args, {
        cwd: runAs.home,
        env: wrapped.env,
        timeoutMs: Math.min(2000, left),
      });
      if (parseDaemonOrigin(status.stdout) === "foreground") return { ok: true };
      await sleep(250);
    }

    return { ok: false, status: 502, error: "The daemon unit runs, but the daemon did not answer." };
  }

  /**
   * Whether the daemon of the unit runs an older definition than the unit file. That is so when systemd needs a reload, or
   * when the main process of an active unit started before the file was last written. An inactive unit, or one without
   * a main start time, is not stale: the `start` that follows reads the file anyway.
   */
  private async daemonIsStale(unit: string, file: string, timeout: { timeoutMs: number }): Promise<boolean> {
    const shown = await this.sysctl(
      ["show", "--timestamp=unix", "-p", "ActiveState,ExecMainStartTimestamp,NeedDaemonReload", unit],
      timeout,
    );
    if (shown.code !== 0) return false;
    const values = showValues(shown.stdout);
    if (values.NeedDaemonReload === "yes") return true;
    if (values.ActiveState !== "active") return false;
    const started = parseUnixTimestamp(values.ExecMainStartTimestamp);
    if (started === null) return false;
    const written = await stat(file).then(
      (info) => info.mtimeMs,
      () => undefined,
    );
    if (written === undefined) return false;
    // systemd gives whole seconds. A start in the same second as the write counts as newer, so that a daemon that
    // started just after its unit was written does not restart.
    return Date.parse(started) < Math.floor(written / 1000) * 1000;
  }

  private sysctl(args: string[], options?: { timeoutMs: number }) {
    return this.run("systemctl", [...(this.cfg.scope === "user" ? ["--user"] : []), ...args], options);
  }

  private file(id: string): string {
    return join(this.cfg.unitDir, unitName(id));
  }

  private async show(id: string): Promise<{ state: string; startedAt: string | null }> {
    const runResult = await this.sysctl([
      "show",
      "--timestamp=unix",
      "-p",
      "ActiveState,SubState,ActiveEnterTimestamp",
      unitName(id),
    ]);
    const kv = showValues(runResult.stdout);
    return { state: kv.ActiveState || "unknown", startedAt: parseUnixTimestamp(kv.ActiveEnterTimestamp) };
  }

  /** The description of an instance whose unit file is known to be managed. */
  private async describeManaged(id: string, content: string): Promise<Instance> {
    const instance = await this.describe(id, content);
    if (!instance) throw new HttpError(404, "instance not found");

    return instance;
  }

  private async describe(id: string, content: string): Promise<Instance | null> {
    const managed = parseManaged(content);
    if (!managed) return null;
    const user = parseUnitUser(content);
    return {
      id,
      path: managed.path,
      name: nameFromUnit(content),
      settings: parseUnitSettings(content),
      ...(user ? { user } : {}),
      ...(await this.show(id)),
    };
  }

  /** The identity to run Claude Code as the target user. A root node also needs the ids of the default user. */
  private async identityOf(target: Target): Promise<Identity> {
    const base = { home: target.runAs.home, path: target.runAs.path };
    if (target.uid !== undefined && target.gid !== undefined) return switchedIdentity(base, target.uid, target.gid);

    // The default user has no uid in the target. A root node still needs it: a file written for this user must be owned by
    // it, never by root, and the owner check on a real file behind a symlink needs it too. Same lookup as trustIds().
    if (target.isDefault && this.isRoot()) {
      const ids = await this.trustIds(target);
      if (ids.uid !== undefined && ids.gid !== undefined) return switchedIdentity(base, ids.uid, ids.gid);
    }

    return base;
  }

  async claudeHome(id: string): Promise<{
    path: string;
    home: string;
    identity?: Identity;
    claudeBin: string;
    user: string;
    scope: "system" | "user";
  }> {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new HttpError(404, "instance not found");
    const { content, managed } = await this.readManagedUnit(id);
    let target: Target;

    try {
      target = await this.target(parseUnitUser(content) ?? undefined);
    } catch (error) {
      // The unit names a user that no longer exists (or that this host can no longer switch to).
      if (error instanceof HttpError && error.status === 400) throw new HttpError(404, "instance user not found");
      throw error;
    }

    const identity = await this.identityOf(target);

    return {
      path: managed.path,
      home: target.runAs.home,
      identity,
      claudeBin: target.runAs.claudeBin,
      user: target.runAs.user,
      scope: this.cfg.scope,
    };
  }

  /** Validate id and require an existing managed unit file; otherwise 400/404. Runner is never touched. */
  private async requireManaged(id: string): Promise<void> {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new HttpError(404, "instance not found");
    await this.readManagedUnit(id);
  }

  /** The text and the folder of the managed unit of the id (already checked). A missing or foreign file is 404. */
  private async readManagedUnit(id: string): Promise<{ content: string; managed: { path: string } }> {
    let content: string;

    try {
      content = await readFile(this.file(id), "utf8");
    } catch {
      throw new HttpError(404, "instance not found");
    }

    const managed = parseManaged(content);
    if (!managed) throw new HttpError(404, "instance not found");
    return { content, managed };
  }

  async list(): Promise<Instance[]> {
    let files: string[];

    try {
      files = await readdir(this.cfg.unitDir);
    } catch {
      return [];
    }

    const out: Instance[] = [];

    for (const unit of await this.managedUnits(files)) {
      const inst = await this.describe(unit.id, unit.content);
      if (inst) out.push(inst);
    }

    return out;
  }

  async memory(background: Map<string, BackgroundProcess[]>): Promise<Map<string, number>> {
    const files = await readdir(this.cfg.unitDir).catch(() => []);
    const ids = new Map((await this.managedUnits(files)).map(({ id }) => [unitName(id), id]));
    if (ids.size === 0) return new Map();
    // One call for all units, with a time limit: a sample runs every few seconds.
    const result = await this.sysctl(["show", "-p", "Id,ActiveState,ControlGroup,MainPID", ...ids.keys()], {
      timeoutMs: MEMORY_SHOW_TIMEOUT_MS,
    });
    if (result.code !== 0) throw new Error("systemctl show failed");
    const units = result.stdout.split("\n\n").flatMap((block) => {
      const kv = showValues(block);
      const id = ids.get(kv.Id);
      return id && kv.ActiveState === "active" && kv.ControlGroup
        ? [{ id, cgroup: kv.ControlGroup, mainPid: Number(kv.MainPID) }]
        : [];
    });
    return instanceMemory(units, background, this.memoryReads);
  }

  /** The id and the text of each managed instance unit among `files` of the unit folder, by name. It runs no command. */
  private async managedUnits(files: string[]): Promise<{ id: string; content: string }[]> {
    const out: { id: string; content: string }[] = [];

    for (const file of [...files].sort()) {
      const match = UNIT_FILE_RE.exec(file);
      if (!match) continue;
      let content: string;

      try {
        content = await readFile(join(this.cfg.unitDir, file), "utf8");
      } catch {
        continue;
      }

      if (parseManaged(content)) out.push({ id: match[1], content });
    }

    return out;
  }

  /** If the settings ask for worktree and the folder is not a git repository, this throws 400. */
  private async checkWorktree(patch: SettingsPatch, real: string): Promise<void> {
    if (patch.spawnMode === "worktree" && (await this.repoKind(real)) === undefined) {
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
    const plan = await this.planStart(input);
    if (this.guard.isBusy(plan.id)) throw await this.conflict(plan);
    const release = this.guard.begin(plan.id, plan.unitUser);

    try {
      return await this.createUnit(plan, input.addTrust);
    } finally {
      release();
    }
  }

  /** Checks the input of `start` and works out the folder, the id, the name, the user and the settings of the unit. */
  private async planStart(input: {
    path: string;
    name?: string;
    user?: string;
    settings?: SettingsPatch;
  }): Promise<StartPlan> {
    checkStartInput(input);
    const real = await this.resolvePath(input.path, this.cfg.roots);
    // The operator list gives the defaults. Without settings the unit stays as it was before settings existed.
    const merged: InstanceSettings = {
      ...settingsFromArgs(this.cfg.claudeRcArgs),
      ...definedFields(input.settings ?? {}),
    };
    // The check uses the value that the unit really gets, so an operator default of worktree is checked too.
    await this.checkWorktree(merged, real);
    const target = await this.requestedTarget(input.user);

    return {
      real,
      id: instanceId(real),
      name: input.name ?? defaultName(this.cfg, real),
      target,
      unitUser: this.cfg.scope === "user" ? undefined : target.runAs.user,
      settings: input.settings === undefined ? undefined : merged,
    };
  }

  /** The 409 for a folder that has an instance or is just getting one. */
  private async conflict(plan: Pick<StartPlan, "id" | "real" | "name">): Promise<HttpError> {
    const { id, real, name } = plan;
    let inst: Instance | null = null;

    try {
      inst = await this.describe(id, await readFile(this.file(id), "utf8"));
    } catch {
      /* file not yet written by the in-flight call */
    }

    if (!inst) {
      const user = this.guard.info(id);
      inst = { id, path: real, name, ...(user ? { user } : {}), state: "activating", startedAt: null };
    }

    const msg = inst.user ? `already running in this directory as ${inst.user}` : "instance already exists";
    return new HttpError(409, msg, { instance: inst });
  }

  /** Writes the unit file of a new instance and starts the unit. The caller holds the in-flight mark of the id. */
  private async createUnit(plan: StartPlan, addTrust: boolean | undefined): Promise<Instance> {
    const { id, real, name, target, unitUser, settings } = plan;
    const content = await this.renderFor(target, { path: real, name, settings });

    // One folder, one instance: the duplicate check comes before trust, so a 409 never changes trust.
    if (await this.fileExists(this.file(id))) throw await this.conflict(plan);
    await this.ensureTrusted(target, real, addTrust);
    await this.writeNewUnit(plan, content);
    await this.enableNewUnit(id);

    return {
      id,
      path: real,
      name,
      settings: parseUnitSettings(content),
      ...(unitUser ? { user: unitUser } : {}),
      ...(await this.show(id)),
    };
  }

  private fileExists(file: string): Promise<boolean> {
    return access(file).then(
      () => true,
      () => false,
    );
  }

  /** Makes sure that the folder is trusted for the user, or throws 428 when it is not and `addTrust` is not set. */
  private async ensureTrusted(target: Target, real: string, addTrust: boolean | undefined): Promise<void> {
    const isTrusted = await this.trust.checker(target.runAs.home);
    if (await isTrusted(real)) return;

    if (!addTrust) {
      throw new HttpError(428, `folder is not trusted for ${target.runAs.user}`, {
        code: "untrusted",
        user: target.runAs.user,
        path: real,
      });
    }

    const { uid, gid } = await this.trustIds(target);
    // The trust is kept on purpose if a later step fails: the person asked to trust this folder.
    await this.trust.add({ home: target.runAs.home, uid, gid }, real);
  }

  private async writeNewUnit(plan: StartPlan, content: string): Promise<void> {
    await mkdir(this.cfg.unitDir, { recursive: true });

    try {
      await writeFile(this.file(plan.id), content, { flag: "wx", mode: 0o644 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw await this.conflict(plan);
      throw error;
    }
  }

  /** Reloads systemd and enables the new unit. When that fails, the unit file goes away again. */
  private async enableNewUnit(id: string): Promise<void> {
    const unit = unitName(id);
    await this.sysctl(["daemon-reload"]);
    const runResult = await this.sysctl(["enable", "--now", unit]);
    if (runResult.code === 0) return;
    await this.sysctl(["disable", unit]); // best effort: undo a partial enable
    await unlink(this.file(id)).catch(() => {});
    await this.sysctl(["daemon-reload"]);
    throw new HttpError(500, `failed to start ${unit}: ${runResult.stderr.trim()}`);
  }

  async stop(id: string): Promise<void> {
    this.guard.requireIdle(id);
    const release = this.guard.begin(id);

    try {
      await this.requireManaged(id);
      const unit = unitName(id);
      const runResult = await this.sysctl(["disable", "--now", unit]);
      if (runResult.code !== 0) throw new HttpError(500, `failed to stop ${unit}: ${runResult.stderr.trim()}`);

      try {
        await unlink(this.file(id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          await this.sysctl(["daemon-reload"]);
          throw new HttpError(500, `failed to remove ${unit}`);
        }
      }

      await this.sysctl(["daemon-reload"]);
    } finally {
      release();
    }
  }

  /** Stops the unit and takes it out of the boot start, and keeps the unit file. `resume` undoes it. */
  async pause(id: string): Promise<void> {
    await this.change(id, ["disable", "--now"], "pause");
  }

  async resume(id: string): Promise<void> {
    await this.change(id, ["enable", "--now"], "resume");
  }

  /** Checks the trust of the folder of an instance, as `start` does for a new one. */
  private async ensureInstanceTrusted(id: string, addTrust: boolean | undefined): Promise<void> {
    const { path, user } = await this.claudeHome(id);
    await this.ensureTrusted(await this.target(user), path, addTrust);
  }

  async restart(id: string, addTrust?: boolean): Promise<void> {
    this.guard.requireIdle(id);
    const release = this.guard.begin(id);

    try {
      await this.requireManaged(id);
      // A restart starts a unit that is not running. So a paused instance must be resumed first.
      if (await this.isPaused(id)) throw new HttpError(409, "instance is paused, resume it first");
      await this.ensureInstanceTrusted(id, addTrust);
      const unit = unitName(id);
      const runResult = await this.sysctl(["restart", unit]);
      if (runResult.code !== 0) throw new HttpError(500, `failed to restart ${unit}: ${runResult.stderr.trim()}`);
    } finally {
      release();
    }
  }

  /**
   * A paused instance is one whose unit is not enabled and not active. That is the state that `pause` leaves.
   * A unit that runs but is not enabled (started by hand) is not paused. A crash loop (enabled, activating) is not a pause.
   */
  private async isPaused(id: string): Promise<boolean> {
    const unit = unitName(id);
    const runResult = await this.sysctl(["show", "-p", "ActiveState,UnitFileState", unit]);
    if (runResult.code !== 0)
      throw new HttpError(500, `failed to read the state of ${unit}: ${runResult.stderr.trim()}`);
    const kv = showValues(runResult.stdout);
    return kv.UnitFileState !== "enabled" && kv.ActiveState !== "active";
  }

  /** Write the file under a temporary name and rename it over the old one, so a reader never sees half a file. */
  private async replaceFile(file: string, content: string): Promise<void> {
    const tmp = `${file}.tmp`;

    try {
      await writeFile(tmp, content, { mode: 0o644 });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  /** One look at the unit for the wait after a change. Exit code 69 counts first, as the unit can show activating between restarts. */
  private async probe(id: string): Promise<ProbeResult> {
    const runResult = await this.sysctl(["show", "-p", "ActiveState,SubState,ExecMainStatus", unitName(id)]);
    if (runResult.code !== 0) return "down";
    const kv = showValues(runResult.stdout);
    if (kv.ExecMainStatus === String(REFUSED_EXIT_CODE)) return "refused";
    return kv.ActiveState === "active" ? "up" : "down";
  }

  async update(id: string, patch: SettingsPatch): Promise<UpdateResult> {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new HttpError(404, "instance not found");
    // The guard answers before the first await, so two calls at the same time cannot both pass. While the change runs,
    // stop, pause, resume, restart and start of this folder get 409.
    const release = this.guard.beginChange(id);

    try {
      return await this.changeSettings(id, patch);
    } finally {
      release();
    }
  }

  /** The change of one instance. The caller holds the change lock and the in-flight mark of the id. */
  private async changeSettings(id: string, patch: SettingsPatch): Promise<UpdateResult> {
    if (!isValidPatch(patch)) throw new HttpError(400, "invalid settings");
    const { content: old, managed } = await this.readManagedUnit(id);
    const previous = parseUnitSettings(old);
    const next: InstanceSettings = { ...previous, ...definedFields(patch) };
    // Nothing changes, so there is nothing to apply later: the answer is applied true.
    if (sameSettings(previous, next)) return { instance: await this.describeManaged(id, old), previous, applied: true };
    await this.checkWorktree(patch, managed.path);
    const content = await this.renderAgain(old, next);
    const paused = await this.isPaused(id);
    await new UnitReplacement(this.unitControl(), id, this.file(id)).replace({ content, old, paused, previous });
    return { instance: await this.describeManaged(id, content), previous, applied: !paused };
  }

  private unitControl(): UnitControl {
    return {
      systemctl: (args) => this.sysctl(args),
      replaceFile: (file, content) => this.replaceFile(file, content),
      probe: (id) => this.probe(id),
      sleep: this.sleep,
    };
  }

  private async change(id: string, args: string[], verb: string): Promise<void> {
    this.guard.requireIdle(id);
    const release = this.guard.begin(id);

    try {
      await this.requireManaged(id);
      const unit = unitName(id);
      const runResult = await this.sysctl([...args, unit]);
      if (runResult.code !== 0) throw new HttpError(500, `failed to ${verb} ${unit}: ${runResult.stderr.trim()}`);
    } finally {
      release();
    }
  }

  async logs(id: string, lines: number): Promise<string> {
    await this.requireManaged(id);
    const lineCount = Math.min(500, Math.max(1, Math.trunc(Number.isFinite(lines) ? lines : 100)));
    const runResult = await this.run("journalctl", [
      ...(this.cfg.scope === "user" ? ["--user"] : []),
      "-u",
      unitName(id),
      "-n",
      String(lineCount),
      "--no-pager",
      "-o",
      "cat",
    ]);
    if (runResult.code !== 0)
      throw new HttpError(
        500,
        `failed to read logs: ${runResult.stderr.trim() || `journalctl exited ${runResult.code}`}`,
      );
    return runResult.stdout;
  }
}
