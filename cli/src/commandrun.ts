import type { Flags } from "./args";
import { ExitError } from "./creds";
import { sanitizeLine } from "./format";
import { HubError } from "./hub";
import type { HubClient } from "./hub";

export interface Settings {
  createSession: boolean;
  spawnMode: string;
}

export interface Instance {
  id: string;
  path: string;
  name: string;
  state: string;
  startedAt: string | null;
  user?: string;
  settings?: Settings;
  /** Bytes. An older node does not send it. */
  memory?: number;
}

/** The settings that the user asked for. Only the given fields are set. */
export interface WantedSettings {
  createSession?: boolean;
  spawnMode?: string;
}

/** What one command gets: its words and flags, the hub, and where to print. */
export interface CommandInput {
  args: string[];
  flags: Flags;
  hub: HubClient;
  out: (value: string) => void;
  sleep?: (ms: number) => Promise<void>;
  readLine?: (prompt: string) => Promise<string>;
}

/** A job that the hub runs and the command asks about until it ends. */
export interface PollSpec {
  path: string;
  intervalMs: number;
  /** The state that means "still running". */
  keep: string;
  /** The text when the job is lost. `last` is the text of the last error. */
  lost: (last?: string) => string;
  timeout: string;
}

export interface PollState {
  state: string;
  path?: string;
  error?: string;
}

const POLL_LIMIT_MS = 11 * 60 * 1000;
const MAX_POLL_FAILURES = 5;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Quotes a word for a POSIX shell when it holds anything outside [A-Za-z0-9_./-]. */
export const shellQuote = (text: string) =>
  /^[A-Za-z0-9_./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/** Fails with the usage line when a command has fewer than `min` words. */
export function need(args: string[], min: number, usage: string): void {
  if (args.length < min) throw new ExitError(`usage: claude-rc ${usage}`, 1);
}

export const cannotClone = () => new ExitError("this host cannot clone. Update the node.", 1);

/** The text of anything that was thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True for an answer of the hub with this status. */
export function isHubStatus(error: unknown, status: number): error is HubError {
  return error instanceof HubError && error.status === status;
}

/** Expired credentials (code 2) and a refused token (401, 403) will not fix themselves: they show as they are. */
function isFinalPollError(error: unknown): boolean {
  if (error instanceof HubError) return error.status === 401 || error.status === 403;
  return error instanceof ExitError && error.code === 2;
}

/** The checks of the session flags, before any call. */
function checkSettingFlags(flags: Flags): void {
  if (flags["create-session"] && flags["no-create-session"])
    throw new ExitError("use either --create-session or --no-create-session, not both", 1);
  if (flags.spawn !== undefined && flags.spawn !== "same-dir" && flags.spawn !== "worktree")
    throw new ExitError(`--spawn must be same-dir or worktree, not "${sanitizeLine(flags.spawn)}"`, 1);
}

function createSessionSetting(flags: Flags): WantedSettings {
  if (flags["create-session"]) return { createSession: true };
  if (flags["no-create-session"]) return { createSession: false };
  return {};
}

/** The state that one command run shares: the hub, the flags, the host path and the ways to print and wait. */
export class CommandRun {
  readonly args: string[];
  readonly flags: Flags;
  readonly hub: HubClient;
  readonly host: string;
  readonly readLine: ((prompt: string) => Promise<string>) | undefined;
  private readonly printLine: (value: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(input: CommandInput) {
    this.args = input.args;
    this.flags = input.flags;
    this.hub = input.hub;
    this.host = `/cli/api/hosts/${encodeURIComponent(input.flags.host ?? "local")}`;
    this.printLine = input.out;
    this.sleep = input.sleep ?? defaultSleep;
    this.readLine = input.readLine;
  }

  out(value: string): void {
    this.printLine(value);
  }

  /** Prints the value as JSON with `--json`, and the plain text otherwise. */
  show(value: unknown, plain: () => string): void {
    this.out(this.flags.json ? JSON.stringify(value, null, 2) : plain());
  }

  /** The settings the user asked for. Only the given fields are set. */
  wantedSettings(): WantedSettings {
    checkSettingFlags(this.flags);
    return {
      ...createSessionSetting(this.flags),
      ...(this.flags.spawn !== undefined ? { spawnMode: this.flags.spawn } : {}),
    };
  }

  /** An older node ignores `user` without an error. When --user is given, ask for `/users` first so that it fails instead. */
  async requireUserSupport(): Promise<void> {
    if (this.flags.user === undefined) return;

    try {
      await this.hub.request("GET", `${this.host}/users`);
    } catch (error) {
      if (isHubStatus(error, 404)) throw new ExitError("this host does not support --user. Update the node.", 1);
      throw error;
    }
  }

  /** An old node or an old hub ignores the settings fields and still starts. When a settings flag is given, ask for the help route first so that it fails instead. */
  async requireSettingsSupport(): Promise<void> {
    if (Object.keys(this.wantedSettings()).length === 0) return;

    try {
      await this.hub.request("GET", `${this.host}/instance-settings`);
    } catch (error) {
      if (isHubStatus(error, 404))
        throw new ExitError("This node cannot take instance settings. Update the node and the hub first.", 1);
      throw error;
    }
  }

  /** Asks the hub for a route that an old node does not have. A 404 says that this host cannot do it. */
  async requestOrCannotClone<Value>(method: "GET" | "POST", path: string, body?: unknown): Promise<Value> {
    try {
      return await this.hub.request<Value>(method, path, body);
    } catch (error) {
      if (isHubStatus(error, 404)) throw cannotClone();
      throw error;
    }
  }

  /** Polls until the state is not `keep`. Retries a failed poll on the next tick and gives up after 5 in a row or on a 404. */
  async poll(spec: PollSpec): Promise<PollState> {
    let failures = 0;
    let waited = 0;

    while (waited < POLL_LIMIT_MS) {
      await this.sleep(spec.intervalMs);
      waited += spec.intervalMs;

      try {
        const pollState = await this.hub.request<PollState>("GET", spec.path);
        failures = 0;
        if (pollState.state !== spec.keep) return pollState;
      } catch (error) {
        if (isHubStatus(error, 404)) throw new ExitError(spec.lost(), 1);
        if (isFinalPollError(error)) throw error;
        if (++failures >= MAX_POLL_FAILURES) throw new ExitError(spec.lost(errorText(error)), 1);
      }
    }

    throw new ExitError(spec.timeout, 1);
  }
}
