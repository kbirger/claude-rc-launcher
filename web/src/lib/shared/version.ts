// Same rules as server/src/versions.ts (the web page cannot import the server).
const KNOWN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TEST_BUILD = /^(\d+\.\d+\.\d+)-test\.[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*(?:\+[0-9A-Za-z.-]+)?$/;
const LOCAL_BUILD = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\+[0-9A-Za-z.-]+$/;

/** True for a test build such as `0.33.1-test.ssh.5bf4ca1` (an unreviewed build of a branch). */
export function isTestBuild(value?: string): boolean {
  return value !== undefined && TEST_BUILD.test(value);
}

/** The text for a version: a test build shows as `0.33.1 (test build)`, any other version as it is. */
export function versionLabel(value: string): string {
  const base = TEST_BUILD.exec(value)?.[1];
  return base ? `${base} (test build)` : value;
}

/**
 * The release a version is, or is based on: `0.12.4` is itself, a local build `0.12.4+branch.sha` and a test build
 * `0.12.4-test.branch.sha` are based on `0.12.4`, `dev` has none.
 */
export function releaseOf(value?: string): string | undefined {
  if (!value) return undefined;
  const test = TEST_BUILD.exec(value);
  if (test) return test[1];
  return KNOWN.test(value) ? value : LOCAL_BUILD.exec(value)?.[1];
}

const isNumeric = (part: string) => /^\d+$/.test(part);

// One dot-separated part of a pre-release: numbers compare as numbers and come before text, text compares as text.
function comparePart(left: string, right: string): number {
  const leftNumeric = isNumeric(left);
  const rightNumeric = isNumeric(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function comparePre(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");

  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const diff = comparePart(leftPart, rightPart);
    if (diff !== 0) return diff;
  }

  return 0;
}

function compareReleases(left: string, right: string): number {
  const ma = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(left)!;
  const mb = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(right)!;

  for (let index = 1; index <= 3; index++) {
    const diff = Number(ma[index]) - Number(mb[index]);
    if (diff !== 0) return diff;
  }

  if (ma[4] === undefined && mb[4] === undefined) return 0;
  if (ma[4] === undefined) return 1;
  if (mb[4] === undefined) return -1;
  return comparePre(ma[4], mb[4]);
}

/**
 * True when `value` is older than `latest`: its release is lower, or it is a test build of that release.
 * A version without a release (`dev`, missing) is never behind.
 */
export function isBehind(value?: string, latest?: string): boolean {
  const release = releaseOf(value);
  const latestRelease = releaseOf(latest);
  if (release === undefined || latestRelease === undefined) return false;
  const order = compareReleases(release, latestRelease);
  return order < 0 || (order === 0 && isTestBuild(value) && !isTestBuild(latest));
}
