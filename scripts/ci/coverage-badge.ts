// Turns the two coverage reports into the JSON of the README badge (the shields.io endpoint format) and into one
// line report with paths from the repository root.
// Usage: bun scripts/ci/coverage-badge.ts, after `bun run test:coverage`. It writes coverage/badge.json and
// coverage/lcov.info.
// The number is the share of covered lines of the server, the CLI and the web UI together. Bun reports only the
// server and CLI files that a test loads, so a file that no test loads does not lower the number.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export interface Lines {
  found: number;
  hit: number;
}

const REPORTS = [
  // The server report also lists tests and scripts, which are not part of the number.
  { file: "coverage/server/lcov.info", folders: ["server/src/", "cli/src/"], root: "" },
  // Paths in the web report are relative to web/.
  { file: "web/coverage/lcov.info", folders: ["src/"], root: "web/" },
];

const COLORS: [number, string][] = [
  [90, "brightgreen"],
  [80, "green"],
  [70, "yellowgreen"],
  [60, "yellow"],
];

/** The lines of the files in an lcov report whose path starts with one of `folders`. */
export function countLines(lcov: string, folders: string[]): Lines {
  const total = { found: 0, hit: 0 };
  let counted = false;

  for (const line of lcov.split("\n")) {
    const [key, value = ""] = line.split(":", 2);

    if (key === "SF") counted = folders.some((folder) => value.startsWith(folder));
    else if (counted && key === "LF") total.found += Number(value);
    else if (counted && key === "LH") total.hit += Number(value);
  }

  return total;
}

/**
 * The line data of the same files, with `root` before each path. It leaves out the function and branch data, which
 * keeps the report small enough for a gist.
 */
export function lineRecords(lcov: string, folders: string[], root: string): string {
  let kept = "";
  let counted = false;

  for (const line of lcov.split("\n")) {
    const [key, value = ""] = line.split(":", 2);

    if (key === "SF") {
      counted = folders.some((folder) => value.startsWith(folder));
      if (counted) kept += `SF:${root}${value}\n`;
    } else if (counted && ["DA", "LF", "LH", "end_of_record"].includes(key)) {
      kept += `${line}\n`;
    }
  }

  return kept;
}

export function badge(parts: Lines[]) {
  if (parts.some((part) => part.found === 0)) throw new Error("a coverage report has no lines to count");

  const found = parts.reduce((sum, part) => sum + part.found, 0);
  const percent = (100 * parts.reduce((sum, part) => sum + part.hit, 0)) / found;
  const color = COLORS.find(([least]) => percent >= least)?.[1] ?? "red";

  return { schemaVersion: 1, label: "coverage", message: `${percent.toFixed(1)}%`, color };
}

if (import.meta.main) {
  const reports = REPORTS.map((report) => ({ ...report, lcov: readFileSync(report.file, "utf8") }));
  const result = badge(reports.map(({ lcov, folders }) => countLines(lcov, folders)));
  const json = JSON.stringify(result);
  // GitHub Actions shows this file on the summary page of the run.
  const summary = process.env.GITHUB_STEP_SUMMARY;

  if (summary) appendFileSync(summary, `### Line coverage: ${result.message}\n`);

  writeFileSync("coverage/badge.json", `${json}\n`);
  const lines = reports.map(({ lcov, folders, root }) => lineRecords(lcov, folders, root)).join("");

  writeFileSync("coverage/lcov.info", lines);
  console.log(json);
}
