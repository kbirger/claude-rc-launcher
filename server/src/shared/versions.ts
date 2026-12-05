/** Version rules shared by the web version check. */

const KNOWN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Strips one leading `v`. */
export function normalizeVersion(text: string): string {
  return text.startsWith("v") ? text.slice(1) : text;
}

/** True only for `X.Y.Z` with an optional `-prerelease` and no `+`. */
export function isKnownVersion(value: string | undefined): value is string {
  return value !== undefined && KNOWN.test(value);
}

/** A test build: an unreviewed build of a branch, `X.Y.Z-test.<branch>.<sha>`. It is published as a GitHub pre-release. */
const TEST_BUILD = /^(\d+\.\d+\.\d+)-test\.[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*(?:\+[0-9A-Za-z.-]+)?$/;

/** True for a test build such as `0.33.1-test.ssh.5bf4ca1`. */
export function isTestBuild(value: string | undefined): boolean {
  return value !== undefined && TEST_BUILD.test(value);
}

const LOCAL_BUILD = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\+[0-9A-Za-z.-]+$/;

/**
 * The release a version is, or is based on. A release (`X.Y.Z`, optionally `-prerelease`) is its own release. A local build
 * (`X.Y.Z+branch.sha`, the last tag plus build metadata) is based on its tag, and the build metadata does not count in
 * a comparison (semantic versioning ignores it). A test build (`X.Y.Z-test.branch.sha`) is based on `X.Y.Z` in the same way:
 * its suffix does not count, so it is never behind the release it is based on. `dev` and anything else has none.
 */
export function releaseOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const test = TEST_BUILD.exec(value);
  if (test) return test[1];
  return KNOWN.test(value) ? value : LOCAL_BUILD.exec(value)?.[1];
}

/**
 * The release that a node can install to match `value`, or undefined. A release and a local build give the release they
 * are based on. A test build gives none: its base can be a release that is not published yet.
 */
export function installableRelease(value: string | undefined): string | undefined {
  return isTestBuild(value) ? undefined : releaseOf(value);
}

/** Compares one pre-release identifier list; numbers sort below text. */
function comparePre(left: string, right: string): number {
  const pa = left.split(".");
  const pb = right.split(".");

  for (let index = 0; index < Math.max(pa.length, pb.length); index++) {
    if (index >= pa.length) return -1;
    if (index >= pb.length) return 1;
    const diff = compareIdentifier(pa[index], pb[index]);
    if (diff !== 0) return diff;
  }

  return 0;
}

/** Compares two identifiers of a pre-release: two numbers as numbers, a number below a text, two texts as text. */
function compareIdentifier(left: string, right: string): number {
  const leftIsNumber = /^\d+$/.test(left);
  const rightIsNumber = /^\d+$/.test(right);
  if (leftIsNumber && rightIsNumber) return Number(left) - Number(right);
  if (leftIsNumber !== rightIsNumber) return leftIsNumber ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Compares the major, minor and patch numbers of two matches of `KNOWN`. */
function compareReleaseNumbers(left: RegExpExecArray, right: RegExpExecArray): number {
  for (let index = 1; index <= 3; index++) {
    const diff = Number(left[index]) - Number(right[index]);
    if (diff !== 0) return diff;
  }

  return 0;
}

/** Compares the pre-release parts of the same release. A version with no pre-release is the higher one. */
function compareOptionalPre(left: string | undefined, right: string | undefined): number {
  if (left === undefined && right === undefined) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return comparePre(left, right);
}

/** Compares two known versions numerically; a pre-release is below its release. */
export function compareVersions(left: string, right: string): number {
  const ma = KNOWN.exec(left);
  const mb = KNOWN.exec(right);
  if (!ma || !mb) throw new Error(`unknown version: ${ma ? right : left}`);

  const diff = compareReleaseNumbers(ma, mb);
  return diff !== 0 ? diff : compareOptionalPre(ma.at(4), mb.at(4));
}

/**
 * True only when both versions have a release (see `releaseOf`) and `current` is older: its release is lower, or it is a
 * test build of the target release. A test build is made before the release that has its number.
 */
export function isStale(current: string | undefined, target: string | undefined): boolean {
  const currentRelease = releaseOf(current);
  const targetRelease = releaseOf(target);
  if (currentRelease === undefined || targetRelease === undefined) return false;
  const order = compareVersions(currentRelease, targetRelease);
  return order < 0 || (order === 0 && isTestBuild(current) && !isTestBuild(target));
}

/** The version with the lowest release, as it was given (a local build stays a local build), or undefined if none has a release. */
export function stalestVersion(versions: (string | undefined)[]): string | undefined {
  let lowest: string | undefined;

  for (const version of versions) {
    const release = releaseOf(version);
    if (version === undefined || release === undefined) continue;
    const lowestRelease = releaseOf(lowest);
    if (lowestRelease === undefined || compareVersions(release, lowestRelease) < 0 || isStale(version, lowest))
      lowest = version;
  }

  return lowest;
}
