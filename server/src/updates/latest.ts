import { isTestBuild, normalizeVersion } from "../shared/versions";
import { fetchGithubJson, releaseApiUrl } from "./githubjson";
import { TimedCache } from "./TimedCache";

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

export { DEFAULT_TTL_MS } from "./TimedCache";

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

  const cache = new TimedCache<LatestRelease>({
    ...options,
    async load() {
      try {
        const version = await readLatestVersion(options.fetch);
        return { version, checkedAt: new Date(now()).toISOString() };
      } catch (error) {
        throw error instanceof LatestError ? error : new LatestError(String(error));
      }
    },
  });

  return {
    async get(): Promise<LatestRelease> {
      const value = await cache.get();
      if (value !== undefined) return value;
      const error = cache.lastError();
      throw error instanceof LatestError ? error : new LatestError("no release information");
    },
    peek(): LatestRelease | undefined {
      return cache.peek();
    },
  };
}
