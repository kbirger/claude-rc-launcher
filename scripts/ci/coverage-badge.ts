// Turns the test reports into the README badge, the summary of the CI run and the coverage files.
// Usage: bun scripts/ci/coverage-badge.ts, after `bun run test:coverage`. It writes:
// - coverage/badge.json, in the shields.io endpoint format
// - coverage/lcov.info, with all coverage data, for the HTML report
// - coverage/lines.info, with the line data only, for the gist
// The badge number is the share of covered lines of the server, the CLI and the web UI together. Bun reports only the
// server and CLI files that a test loads, so a file that no test loads does not lower the number.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export interface Count {
  found: number;
  hit: number;
}

export interface Totals {
  lines: Count;
  functions: Count;
  branches: Count;
}

const REPORTS = [
  // The server report also lists tests and scripts, which are not part of the numbers.
  { name: "Server and CLI", file: "coverage/server/lcov.info", folders: ["server/src/", "cli/src/"], root: "" },
  // Paths in the web report are relative to web/.
  { name: "Web UI", file: "web/coverage/lcov.info", folders: ["src/"], root: "web/" },
];

const JUNIT_FILE = "coverage/server/junit.xml";

const COLORS: [number, string][] = [
  [90, "brightgreen"],
  [80, "green"],
  [70, "yellowgreen"],
  [60, "yellow"],
];

const LINE_KEYS = ["SF", "DA", "LF", "LH", "end_of_record"];

// An empty key is the end of the file, and TN is a test name, which these reports leave empty.
const isKept = (key: string, linesOnly: boolean) =>
  key !== "" && key !== "TN" && (!linesOnly || LINE_KEYS.includes(key));

// The key and the value of one lcov line, such as `SF:src/a.ts`.
function splitRecord(line: string) {
  const [key = "", value = ""] = line.split(":", 2);

  return { key, value };
}

/**
 * The records of an lcov report whose path starts with one of `folders`, with `root` before each path. With
 * `linesOnly`, it leaves out the function and branch data, which keeps the report small enough for a gist.
 */
export function selectRecords(lcov: string, folders: string[], root: string, linesOnly = false): string {
  let kept = "";
  let selected = false;

  for (const line of lcov.split("\n")) {
    const { key, value } = splitRecord(line);

    if (key === "SF") selected = folders.some((folder) => value.startsWith(folder));
    if (!selected || !isKept(key, linesOnly)) continue;

    kept += key === "SF" ? `SF:${root}${value}\n` : `${line}\n`;
  }

  return kept;
}

export function totals(lcov: string, folders: string[]): Totals {
  const records = selectRecords(lcov, folders, "").split("\n");
  const sum = (key: string) =>
    records.reduce((total, line) => total + (line.startsWith(`${key}:`) ? Number(line.slice(key.length + 1)) : 0), 0);

  return {
    lines: { found: sum("LF"), hit: sum("LH") },
    functions: { found: sum("FNF"), hit: sum("FNH") },
    branches: { found: sum("BRF"), hit: sum("BRH") },
  };
}

const percent = ({ found, hit }: Count) => `${((100 * hit) / found).toFixed(1)}%`;

const cell = (count: Count) =>
  count.found === 0 ? "not available" : `${percent(count)} (${count.hit}/${count.found})`;

export function coverageTable(parts: (Totals & { name: string })[]): string {
  const rows = parts.map(
    ({ name, lines, functions, branches }) => `| ${name} | ${cell(lines)} | ${cell(functions)} | ${cell(branches)} |`,
  );

  return ["| Part | Lines | Functions | Branches |", "|---|---|---|---|", ...rows].join("\n");
}

/** One line with the test counts of a JUnit report. Vitest writes its own summary for the web tests. */
export function testLine(junit: string): string {
  const root = /<testsuites [^>]*>/.exec(junit)?.[0] ?? "";

  const read = (name: string) => {
    const value = new RegExp(` ${name}="(\\d+)"`).exec(root)?.[1];

    if (value === undefined) throw new Error(`the JUnit report has no count of ${name}`);

    return Number(value);
  };

  const [tests, failures, skipped] = [read("tests"), read("failures"), read("skipped")];

  return `Server and CLI tests: ${tests - failures - skipped} passed, ${failures} failed, ${skipped} skipped`;
}

export function badge(parts: Count[]) {
  if (parts.some((part) => part.found === 0)) throw new Error("a coverage report has no lines to count");

  const total = {
    found: parts.reduce((sum, part) => sum + part.found, 0),
    hit: parts.reduce((sum, part) => sum + part.hit, 0),
  };
  const color = COLORS.find(([least]) => (100 * total.hit) / total.found >= least)?.[1] ?? "red";

  return { schemaVersion: 1, label: "coverage", message: percent(total), color };
}

// GitHub Actions shows this file on the summary page of the run.
function summarize(markdown: string) {
  const summary = process.env.GITHUB_STEP_SUMMARY;

  if (summary) appendFileSync(summary, `${markdown}\n\n`);
}

if (import.meta.main) {
  // First, so that the summary has the counts when a failed test run left no coverage report.
  summarize(testLine(readFileSync(JUNIT_FILE, "utf8")));

  const reports = REPORTS.map((report) => ({ ...report, lcov: readFileSync(report.file, "utf8") }));
  const parts = reports.map(({ name, lcov, folders }) => ({ name, ...totals(lcov, folders) }));
  const result = badge(parts.map((part) => part.lines));
  const json = JSON.stringify(result);
  const select = (linesOnly: boolean) =>
    reports.map(({ lcov, folders, root }) => selectRecords(lcov, folders, root, linesOnly)).join("");

  summarize(`### Line coverage: ${result.message}\n\n${coverageTable(parts)}`);
  writeFileSync("coverage/badge.json", `${json}\n`);
  writeFileSync("coverage/lcov.info", select(false));
  writeFileSync("coverage/lines.info", select(true));
  console.log(json);
}
