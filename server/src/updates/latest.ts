import { isTestBuild, normalizeVersion } from "../shared/versions";
import { fetchGithubJson, releaseApiUrl } from "./githubjson";

export interface LatestRelease {
  version: string;
  checkedAt: string;
}

/** The latest release could not be read and none is cached. */
export class LatestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LatestError";
  }
}

export const DEFAULT_TTL_MS = 300_000;

/** The version of the latest release that GitHub names. A test build, and an answer with no tag, are errors. */
async function readLatestVersion(fetchFn: typeof fetch): Promise<string> {
  const data = await fetchGithubJson(fetchFn, releaseApiUrl("releases/latest"), (message) => new LatestError(message));
  // A body of `null` has no `tag_name` to read: it is an unreadable answer, as a body that is not JSON is.
  if (data === null) throw new LatestError("GitHub sent an unreadable answer");
  const tag = (data as { tag_name?: unknown }).tag_name;
  if (typeof tag !== "string" || !tag) throw new LatestError("GitHub sent no release tag");
  if (isTestBuild(normalizeVersion(tag))) throw new LatestError("GitHub named a test build as the latest release");
  return normalizeVersion(tag);
}

/**
 * Remembers the latest release tag for `ttlMs`. Concurrent calls share one GitHub call. When GitHub fails it
 * serves the last good value and does not call again for `failBackoffMs`; it throws `LatestError` only when
 * there is no value.
 */
export function createLatestRelease(options: {
  fetch: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  failBackoffMs?: number;
  onError?: (message: string) => void;
}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const failBackoffMs = options.failBackoffMs ?? 60_000;
  let cached: { value: LatestRelease; at: number } | undefined;
  let failure: { error: LatestError; at: number } | undefined;
  let inflight: Promise<LatestRelease> | undefined;

  async function load(): Promise<LatestRelease> {
    const version = await readLatestVersion(options.fetch);
    const at = now();
    const value = { version, checkedAt: new Date(at).toISOString() };
    cached = { value, at };
    failure = undefined;
    return value;
  }

  function stale(): LatestRelease {
    if (cached) return cached.value;
    throw failure?.error ?? new LatestError("no release information");
  }

  async function refresh(): Promise<LatestRelease> {
    try {
      return await load();
    } catch (error) {
      failure = { error: error instanceof LatestError ? error : new LatestError(String(error)), at: now() };

      try {
        options.onError?.(failure.error.message);
      } catch {
        // a broken logger must not change the answer
      }

      return stale();
    } finally {
      inflight = undefined;
    }
  }

  /** The answer during the failure backoff: the last good value, or the failure. */
  function staleAnswer(): Promise<LatestRelease> {
    try {
      return Promise.resolve(stale());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  return {
    get(): Promise<LatestRelease> {
      if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.value);
      if (inflight) return inflight;

      if (failure && now() - failure.at < failBackoffMs) return staleAnswer();

      return (inflight = refresh());
    },
    peek(): LatestRelease | undefined {
      return cached?.value;
    },
  };
}
