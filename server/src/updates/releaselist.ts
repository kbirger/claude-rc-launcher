import { compareVersions, isKnownVersion, isStale, isTestBuild, normalizeVersion, releaseOf } from "../shared/versions";
import { RELEASE_REPO } from "./release";

export interface ReleaseNote {
  version: string;
  name: string;
  body: string;
  url: string;
  publishedAt: string;
  /** The text under the `Breaking changes` heading, one paragraph for each entry. */
  breakingSteps?: string;
  /** The same for the `Manual update` heading. */
  manualSteps?: string;
  /** Manual steps for the hub only, and for the nodes only. */
  manualHubSteps?: string;
  manualNodeSteps?: string;
}
export interface ReleaseNotes {
  releases: ReleaseNote[];
  complete: boolean;
  /** A release in the range has the `Breaking changes` heading. */
  breaking: boolean;
  /** A release in the range has the `Manual update` heading, for every machine. */
  manual: boolean;
  /** The same for `Manual update (hub)` and `Manual update (node)`. */
  manualHub: boolean;
  manualNode: boolean;
}

const DEFAULT_TTL_MS = 300_000;

// The headings that cliff.toml writes. Only a whole line counts, so a commit subject cannot set a flag.
const BREAKING_HEADING = /^### Breaking changes[ \t]*\r?$/m;
const MANUAL_HEADING = /^### Manual update[ \t]*\r?$/m;
const MANUAL_HUB_HEADING = /^### Manual update \(hub\)[ \t]*\r?$/m;
const MANUAL_NODE_HEADING = /^### Manual update \(node\)[ \t]*\r?$/m;
const noFlags = { breaking: false, manual: false, manualHub: false, manualNode: false };

/**
 * The text of one section, up to the next heading. The list level that cliff.toml adds is removed, so that numbered
 * steps are not indented twice. Undefined when the body has no such section.
 */
function section(body: string, heading: RegExp): string | undefined {
  const lines = body.replaceAll("\r", "").split("\n");
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return undefined;
  const out: string[] = [];
  // Inside a code block, a `#` line is not a heading and a `- ` line is not a list entry. `indent` is the list
  // indentation that cliff.toml put before the whole block, if it did.
  let fence: { mark: string; indent: boolean } | undefined;

  for (const line of lines.slice(start + 1)) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];

    if (fence) {
      out.push(fence.indent ? line.replace(/^ {2}/, "") : line);
      if (mark === fence.mark) fence = undefined;
    } else if (/^#{1,3} /.test(line)) {
      break;
    } else {
      out.push(line.startsWith("- ") ? `\n${line.slice(2)}` : line.replace(/^ {2}/, ""));
      if (mark) fence = { mark, indent: line.startsWith("  ") };
    }
  }

  return out.join("\n").trim();
}

function withSteps(release: ReleaseNote): ReleaseNote {
  const found = (
    [
      ["breakingSteps", BREAKING_HEADING],
      ["manualSteps", MANUAL_HEADING],
      ["manualHubSteps", MANUAL_HUB_HEADING],
      ["manualNodeSteps", MANUAL_NODE_HEADING],
    ] as const
  ).flatMap(([key, heading]) => {
    const steps = section(release.body, heading);
    return steps === undefined ? [] : [[key, steps] as const];
  });
  return { ...release, ...Object.fromEntries(found) };
}

/**
 * Reads the GitHub release list (newest first, no drafts or prereleases) and answers `between(from, to)`: the releases
 * above `from` up to and including `to`. The list is cached for `ttlMs`, concurrent calls share one GitHub call, and a
 * failure serves the last good list and is not retried for `failBackoffMs`. `between` never throws.
 */
export function createReleaseList(options: {
  fetch: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  failBackoffMs?: number;
  onError?: (message: string) => void;
}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const failBackoffMs = options.failBackoffMs ?? 60_000;
  let cached: { list: ReleaseNote[]; at: number } | undefined;
  let failedAt: number | undefined;
  let inflight: Promise<ReleaseNote[] | undefined> | undefined;
  let forcedAt: number | undefined;

  async function load(): Promise<ReleaseNote[]> {
    let res: Response;

    try {
      res = await options.fetch(`https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=100`, {
        headers: { accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new Error(`could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    let data: unknown;

    try {
      data = await res.json();
    } catch {
      throw new Error("GitHub sent an unreadable answer");
    }

    if (!Array.isArray(data)) throw new Error("GitHub sent no release list");
    const list: ReleaseNote[] = [];

    for (const record of data as (Record<string, unknown> | null)[]) {
      if (
        !record ||
        typeof record !== "object" ||
        record.draft === true ||
        record.prerelease === true ||
        typeof record.tag_name !== "string"
      )
        continue;
      const version = normalizeVersion(record.tag_name);
      if (!isKnownVersion(version) || isTestBuild(version)) continue;
      list.push({
        version,
        name: typeof record.name === "string" && record.name ? record.name : version,
        body: typeof record.body === "string" ? record.body : "",
        url: typeof record.html_url === "string" ? record.html_url : "",
        publishedAt: typeof record.published_at === "string" ? record.published_at : "",
      });
    }

    list.sort((releaseNote, right) => compareVersions(right.version, releaseNote.version));
    cached = { list, at: now() };
    failedAt = undefined;
    return list;
  }

  async function refresh(): Promise<ReleaseNote[] | undefined> {
    try {
      return await load();
    } catch (error) {
      failedAt = now();

      try {
        options.onError?.(error instanceof Error ? error.message : String(error));
      } catch {
        // a broken logger must not change the answer
      }

      return cached?.list;
    } finally {
      inflight = undefined;
    }
  }

  function list(): Promise<ReleaseNote[] | undefined> {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.list);
    if (inflight) return inflight;
    if (failedAt !== undefined && now() - failedAt < failBackoffMs) return Promise.resolve(cached?.list);
    return (inflight = refresh());
  }

  return {
    async between(from: string, to: string): Promise<ReleaseNotes> {
      try {
        const fromRelease = releaseOf(normalizeVersion(from));
        const toRelease = releaseOf(normalizeVersion(to));
        // A test build is older than the release with its number, so the notes of that release are part of the range.
        const newer = (version: string) => isStale(normalizeVersion(from), version);
        if (fromRelease === undefined || toRelease === undefined || !newer(toRelease))
          return { releases: [], complete: true, ...noFlags };
        const before = cached?.at;
        let all = await list();
        // A cached list can be older than the release `to` (a node updated right after a publish). Refresh once, but not
        // more often than the failure backoff, so a `to` that GitHub never lists cannot make a call to GitHub for every request.
        const stale = all?.[0] !== undefined && compareVersions(all[0].version, toRelease) < 0;

        if (
          stale &&
          cached?.at === before &&
          (forcedAt === undefined || now() - forcedAt >= failBackoffMs) &&
          (failedAt === undefined || now() - failedAt >= failBackoffMs)
        ) {
          forcedAt = now();
          all = await (inflight ?? (inflight = refresh()));
        }

        if (!all) return { releases: [], complete: false, ...noFlags };
        const releases = all.filter(
          (releaseNote) => newer(releaseNote.version) && compareVersions(releaseNote.version, toRelease) <= 0,
        );
        const newest = all.at(0);
        const oldest = all.at(-1);
        const complete =
          newest !== undefined &&
          oldest !== undefined &&
          compareVersions(oldest.version, fromRelease) <= 0 &&
          compareVersions(newest.version, fromRelease) >= 0 &&
          compareVersions(newest.version, toRelease) >= 0;
        const has = (heading: RegExp) => releases.some((releaseNote) => heading.test(releaseNote.body));
        return {
          releases: releases.map(withSteps),
          complete,
          breaking: has(BREAKING_HEADING),
          manual: has(MANUAL_HEADING),
          manualHub: has(MANUAL_HUB_HEADING),
          manualNode: has(MANUAL_NODE_HEADING),
        };
      } catch {
        return { releases: [], complete: false, ...noFlags };
      }
    },
  };
}
