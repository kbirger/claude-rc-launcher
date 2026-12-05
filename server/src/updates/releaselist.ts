import { compareVersions, isKnownVersion, isStale, isTestBuild, normalizeVersion, releaseOf } from "../shared/versions";
import { fetchGithubJson, releaseApiUrl } from "./githubjson";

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

/** A code block that is open. `indent` is set when cliff.toml put the list indentation before the whole block. */
interface Fence {
  mark: string;
  indent: boolean;
}
/** One line of a section as it goes into the text, and the code block that is open after it. */
interface SectionLine {
  text: string;
  fence: Fence | undefined;
}

const dedent = (line: string): string => line.replace(/^ {2}/, "");

/** A line inside a code block. The same mark closes the block. */
const fencedLine = (line: string, mark: string | undefined, fence: Fence): SectionLine => ({
  text: fence.indent ? dedent(line) : line,
  fence: mark === fence.mark ? undefined : fence,
});

/** A line outside a code block, with the list level removed. A mark opens a block. */
const openLine = (line: string, mark: string | undefined): SectionLine => ({
  text: line.startsWith("- ") ? `\n${line.slice(2)}` : dedent(line),
  fence: mark ? { mark, indent: line.startsWith("  ") } : undefined,
});

/**
 * The text of one section, up to the next heading. The list level that cliff.toml adds is removed, so that numbered
 * steps are not indented twice. Undefined when the body has no such section.
 */
function section(body: string, heading: RegExp): string | undefined {
  const lines = body.replaceAll("\r", "").split("\n");
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return undefined;
  const out: string[] = [];
  // Inside a code block, a `#` line is not a heading and a `- ` line is not a list entry.
  let fence: Fence | undefined;

  for (const line of lines.slice(start + 1)) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];

    if (!fence && /^#{1,3} /.test(line)) break;
    const read = fence ? fencedLine(line, mark, fence) : openLine(line, mark);
    out.push(read.text);
    fence = read.fence;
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

/** The newest release of the list is older than `toRelease`. An empty or missing list is not behind. */
const isBehind = (all: ReleaseNote[] | undefined, toRelease: string): boolean =>
  all?.[0] !== undefined && compareVersions(all[0].version, toRelease) < 0;

const textOr = (value: unknown, fallback: string): string => (typeof value === "string" && value ? value : fallback);

/** A record of the list that is a published release: no draft, no prerelease and a tag. */
const isPublished = (
  record: Record<string, unknown> | null,
): record is Record<string, unknown> & { tag_name: string } =>
  !!record &&
  typeof record === "object" &&
  record.draft !== true &&
  record.prerelease !== true &&
  typeof record.tag_name === "string";

/** One release of the GitHub list. A record that is not a release of this product, or is a test build, gives none. */
function releaseNoteOf(record: Record<string, unknown> | null): ReleaseNote | undefined {
  if (!isPublished(record)) return undefined;
  const version = normalizeVersion(record.tag_name);
  if (!isKnownVersion(version) || isTestBuild(version)) return undefined;

  return {
    version,
    name: textOr(record.name, version),
    body: textOr(record.body, ""),
    url: textOr(record.html_url, ""),
    publishedAt: textOr(record.published_at, ""),
  };
}

/** The release list of GitHub, newest first. */
async function loadReleases(fetchFn: typeof fetch): Promise<ReleaseNote[]> {
  const data = await fetchGithubJson(fetchFn, releaseApiUrl("releases?per_page=100"), (message) => new Error(message));
  if (!Array.isArray(data)) throw new Error("GitHub sent no release list");

  return (data as (Record<string, unknown> | null)[])
    .map(releaseNoteOf)
    .filter((note): note is ReleaseNote => note !== undefined)
    .sort((releaseNote, right) => compareVersions(right.version, releaseNote.version));
}

function reportError(onError: ((message: string) => void) | undefined, error: unknown): void {
  try {
    onError?.(error instanceof Error ? error.message : String(error));
  } catch {
    // a broken logger must not change the answer
  }
}

/** The range of `between`: the release that the notes start above, the release that they end at, and a check of a version. */
interface Range {
  fromRelease: string;
  toRelease: string;
  newer: (version: string) => boolean;
}

/** The range of two versions, or `undefined` when there is nothing between them. */
function rangeOf(from: string, to: string): Range | undefined {
  const fromRelease = releaseOf(normalizeVersion(from));
  const toRelease = releaseOf(normalizeVersion(to));
  // A test build is older than the release with its number, so the notes of that release are part of the range.
  const newer = (version: string) => isStale(normalizeVersion(from), version);
  if (fromRelease === undefined || toRelease === undefined || !newer(toRelease)) return undefined;
  return { fromRelease, toRelease, newer };
}

/** The list reaches both ends of the range: it holds the release `from` or an older one, and `to` or a newer one. */
function coversRange(all: ReleaseNote[], range: Range): boolean {
  const newest = all.at(0);
  const oldest = all.at(-1);
  return (
    newest !== undefined &&
    oldest !== undefined &&
    compareVersions(oldest.version, range.fromRelease) <= 0 &&
    compareVersions(newest.version, range.fromRelease) >= 0 &&
    compareVersions(newest.version, range.toRelease) >= 0
  );
}

function notesIn(all: ReleaseNote[], range: Range): ReleaseNotes {
  const releases = all.filter(
    (releaseNote) => range.newer(releaseNote.version) && compareVersions(releaseNote.version, range.toRelease) <= 0,
  );
  const has = (heading: RegExp) => releases.some((releaseNote) => heading.test(releaseNote.body));

  return {
    releases: releases.map(withSteps),
    complete: coversRange(all, range),
    breaking: has(BREAKING_HEADING),
    manual: has(MANUAL_HEADING),
    manualHub: has(MANUAL_HUB_HEADING),
    manualNode: has(MANUAL_NODE_HEADING),
  };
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

  const backoffOver = (since: number | undefined) => since === undefined || now() - since >= failBackoffMs;

  async function load(): Promise<ReleaseNote[]> {
    const list = await loadReleases(options.fetch);
    cached = { list, at: now() };
    failedAt = undefined;
    return list;
  }

  async function refresh(): Promise<ReleaseNote[] | undefined> {
    try {
      return await load();
    } catch (error) {
      failedAt = now();
      reportError(options.onError, error);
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

  const forcedReadAllowed = () => backoffOver(forcedAt) && backoffOver(failedAt);

  // The list, read again once when it is older than `toRelease` (a node updated right after a publish), but not more
  // often than the failure backoff: a `to` that GitHub never lists must not cost a call for every request.
  async function listReaching(toRelease: string): Promise<ReleaseNote[] | undefined> {
    const before = cached?.at;
    const all = await list();
    if (!isBehind(all, toRelease) || cached?.at !== before || !forcedReadAllowed()) return all;
    forcedAt = now();
    return await (inflight ?? (inflight = refresh()));
  }

  return {
    async between(from: string, to: string): Promise<ReleaseNotes> {
      try {
        const range = rangeOf(from, to);
        if (!range) return { releases: [], complete: true, ...noFlags };
        const all = await listReaching(range.toRelease);
        return all ? notesIn(all, range) : { releases: [], complete: false, ...noFlags };
      } catch {
        return { releases: [], complete: false, ...noFlags };
      }
    },
  };
}
