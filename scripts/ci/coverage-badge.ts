// Turns the two coverage reports into the JSON of the README badge (the shields.io endpoint format).
// Usage: bun scripts/ci/coverage-badge.ts, after `bun run test:coverage`. It writes coverage/badge.json.
// The number is the share of covered lines of the server, the CLI and the web UI together. Bun reports only the
// server and CLI files that a test loads, so a file that no test loads does not lower the number.
import { readFileSync, writeFileSync } from "node:fs";

export interface Lines {
  found: number;
  hit: number;
}

const REPORTS = [
  // The server report also lists tests and scripts, which are not part of the number.
  { file: "coverage/server/lcov.info", folders: ["server/src/", "cli/src/"] },
  // Paths in the web report are relative to web/.
  { file: "web/coverage/lcov.info", folders: ["src/"] },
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

export function badge(parts: Lines[]) {
  if (parts.some((part) => part.found === 0)) throw new Error("a coverage report has no lines to count");

  const found = parts.reduce((sum, part) => sum + part.found, 0);
  const percent = (100 * parts.reduce((sum, part) => sum + part.hit, 0)) / found;
  const color = COLORS.find(([least]) => percent >= least)?.[1] ?? "red";

  return { schemaVersion: 1, label: "coverage", message: `${percent.toFixed(1)}%`, color };
}

if (import.meta.main) {
  const parts = REPORTS.map(({ file, folders }) => countLines(readFileSync(file, "utf8"), folders));
  const json = JSON.stringify(badge(parts));

  writeFileSync("coverage/badge.json", `${json}\n`);
  console.log(json);
}
