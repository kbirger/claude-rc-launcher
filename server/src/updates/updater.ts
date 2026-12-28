import type { Part } from "../shared/Lifecycle";
import type { RunResult } from "../shared/runner";

export type StepName =
  | "downloading"
  | "verifying"
  | "installing-client"
  | "installing"
  | "installing-helper"
  | "applying-authentik"
  | "restarting"
  | "failed"
  | "up-to-date";

/**
 * The `id` of a check that no update asked for: the authentik host does the blueprint step after it starts with
 * another version. It says how authentik is now, so it settles the authentik warning of any earlier update.
 */
export const CURRENT_CHECK = "current";

/** How the later checks of the authentik blueprint ended. Without an error, authentik matches the release. */
export interface AuthentikCheck {
  /** The `check` of the report that started the checks, or `CURRENT_CHECK`. */
  id: string;
  error?: string;
}

export interface UpdateHooks {
  onStep?(options: { step: StepName; to?: string; client?: string; detail?: string }): void;
  onLog?(line: string): void;
  onAuthentikCheck?(result: AuthentikCheck): void;
}

export interface ClientResult {
  path: string;
  status: "updated" | "up-to-date" | "failed";
  from?: string;
  to?: string;
  error?: string;
}

/** The result of one part of an update besides the binary, such as the sudo helper or the authentik blueprint. */
export interface ComponentResult {
  status: "updated" | "up-to-date" | "skipped" | "failed";
  from?: string;
  to?: string;
  detail?: string;
  error?: string;
  /**
   * Only on a failure that can end by itself: the id of the checks that go on after the update. Their result comes later,
   * as an `AuthentikCheck`. A hub that does not know this field shows the failure as it is.
   */
  check?: string;
}

export interface UpdateReport {
  status: "restarting" | "up-to-date" | "clients-only" | "failed";
  from: string;
  to?: string;
  clients: ClientResult[];
  helper?: ComponentResult;
  authentik?: ComponentResult;
  error?: string;
}

/** Updates this machine. One instance per process: it holds the lock that refuses a second run. */
export interface Updater {
  run(release?: string): Promise<UpdateReport>;
  /** The work that goes on after an update, also after the restart. Missing when there is none. */
  readonly background?: Part | undefined;
}

/**
 * Wraps the builder of an updater so that it runs once per driver, and a process builds one driver. The second call
 * throws, so a process never holds two update locks. A build that throws does not count, so a retry builds again and
 * shows its own error.
 */
export function oneUpdater(build: (hooks: UpdateHooks) => Updater): (hooks: UpdateHooks) => Updater {
  let built = false;

  return (hooks) => {
    if (built) throw new Error("the updater of this process exists already");
    const updater = build(hooks);
    built = true;
    return updater;
  };
}

/** A request the updater does not take: 409 (not an installed service, or an update runs) or 400 (bad release). */
export class UpdateRefused extends Error {
  constructor(
    public readonly status: 409 | 400,
    message: string,
  ) {
    super(message);
    this.name = "UpdateRefused";
  }
}

/** The name of the claude-rc client binary, and the prefix of its `--version` line. */
export const CLIENT = "claude-rc";
/** The host poll asks for client versions, so a hung client must not hold it for long. */
const CLIENT_VERSION_TIMEOUT_MS = 2_000;

/** The version in the first line of `--version` output (`<prefix> <version>`), or undefined when the run failed. */
export function parseVersion(runResult: RunResult, prefix: string): string | undefined {
  const line = runResult.stdout.trim().split("\n")[0] ?? "";
  return runResult.code === 0 && line.startsWith(`${prefix} `) ? line.slice(prefix.length + 1).trim() : undefined;
}

/** The paths of the client copies on this machine. */
export type ClientLookup = () => string[];

export interface ClientVersion {
  path: string;
  version?: string;
}
/** A lookup of the client versions. `reset` drops the cached list and any lookup in flight, so the next call asks again. */
export type ClientVersionsLookup = (() => Promise<ClientVersion[]>) & { reset?: () => void };

/** How the client version lookup runs a client. When `runAsync` is missing, it falls back to `run`. */
export interface ClientVersionIo {
  run(args: string[], opts?: { timeoutMs?: number }): RunResult;
  runAsync?(args: string[], opts?: { timeoutMs?: number }): Promise<RunResult>;
}

// A change in the registry shows within the cache time (60 s), unless `reset()` is called.
/**
 * The client copies on this machine with the version each one reports. The copies are asked in parallel without
 * blocking the event loop, and concurrent callers share one lookup. The list is cached for `ttlMs`, so a host poll
 * does not start a process each time. A copy that does not answer has no `version`.
 */
export function createClientVersions(
  io: ClientVersionIo,
  options: { clients: ClientLookup; ttlMs?: number; now?: () => number },
): ClientVersionsLookup & { reset: () => void } {
  const ttlMs = options.ttlMs ?? 60_000;
  const now = options.now ?? Date.now;
  let cached: { at: number; list: ClientVersion[] } | undefined;
  let inflight: Promise<ClientVersion[]> | undefined;
  // Counts the resets. A lookup that started before a reset does not store its answer.
  let generation = 0;

  const ask = async (path: string): Promise<ClientVersion> => {
    try {
      const opts = { timeoutMs: CLIENT_VERSION_TIMEOUT_MS };
      const runResult = io.runAsync ? await io.runAsync([path, "--version"], opts) : io.run([path, "--version"], opts);
      const version = parseVersion(runResult, CLIENT);
      return version !== undefined ? { path, version } : { path };
    } catch {
      return { path };
    }
  };

  const get = () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.list);

    if (!inflight) {
      // Run the body from a microtask, so that a synchronous throw is a rejection of `p` and `inflight` is set first.
      const gen = generation;
      const promise: Promise<ClientVersion[]> = Promise.resolve().then(async () => {
        const list = await Promise.all(options.clients().map(ask));
        if (gen === generation) cached = { at: now(), list };
        return list;
      });
      inflight = promise;

      const clear = () => {
        if (inflight === promise) inflight = undefined;
      };

      promise.then(clear, clear);
    }

    return inflight;
  };

  const reset = () => {
    generation++;
    cached = undefined;
    inflight = undefined;
  };

  return Object.assign(get, { reset });
}
