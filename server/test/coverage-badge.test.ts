import { describe, expect, test } from "bun:test";
import { badge, coverageTable, selectRecords, testLine, totals } from "../../scripts/ci/coverage-badge";

const record = (file: string, found: number, hit: number) =>
  `TN:\nSF:${file}\nDA:1,1\nLF:${found}\nLH:${hit}\nend_of_record\n`;

const full =
  "TN:\nSF:src/a.ts\nFN:1,load\nFNDA:2,load\nFNF:1\nFNH:1\nDA:1,2\nDA:2,0\nBRDA:1,0,0,1\n" +
  "BRF:4\nBRH:3\nLF:2\nLH:1\nend_of_record\n";

describe("totals", () => {
  test("adds up the lines of the files under the given folders only", () => {
    const lcov = [
      record("server/src/a.ts", 10, 8),
      record("cli/src/b.ts", 5, 5),
      record("server/test/support.ts", 100, 100),
      record("scripts/version.ts", 50, 0),
    ].join("");

    expect(totals(lcov, ["server/src/", "cli/src/"]).lines).toEqual({ found: 15, hit: 13 });
  });

  test("adds up functions and branches", () => {
    const result = totals(full, ["src/"]);

    expect(result.functions).toEqual({ found: 1, hit: 1 });
    expect(result.branches).toEqual({ found: 4, hit: 3 });
  });
});

describe("selectRecords", () => {
  test("keeps all data of the chosen files, with paths from the repository root", () => {
    const lcov = full + record("test/b.ts", 1, 1);

    expect(selectRecords(lcov, ["src/"], "web/")).toBe(full.replace("TN:\n", "").replace("SF:", "SF:web/"));
  });

  test("keeps only the line data when asked", () => {
    expect(selectRecords(full, ["src/"], "", true)).toBe("SF:src/a.ts\nDA:1,2\nDA:2,0\nLF:2\nLH:1\nend_of_record\n");
  });
});

describe("coverageTable", () => {
  test("shows each part, and says when a report has no data of a kind", () => {
    const table = coverageTable([
      { name: "Server and CLI", ...totals(record("a.ts", 4, 3), [""]) },
      { name: "Web UI", ...totals(full, [""]) },
    ]);

    expect(table).toContain("| Server and CLI | 75.0% (3/4) | not available | not available |");
    expect(table).toContain("| Web UI | 50.0% (1/2) | 100.0% (1/1) | 75.0% (3/4) |");
  });
});

describe("testLine", () => {
  test("shows the counts of a JUnit report", () => {
    const xml = '<?xml version="1.0"?>\n<testsuites name="bun test" tests="12" failures="2" skipped="3" time="1">\n';

    expect(testLine(xml)).toBe("Server and CLI tests: 7 passed, 2 failed, 3 skipped");
  });

  test("refuses a file with no test counts", () => {
    expect(() => testLine("<html>")).toThrow("JUnit");
  });
});

describe("badge", () => {
  test("shows the percentage of all parts together, with one decimal", () => {
    const parts = [
      { found: 100, hit: 90 },
      { found: 200, hit: 160 },
    ];

    expect(badge(parts)).toEqual({ schemaVersion: 1, label: "coverage", message: "83.3%", color: "green" });
  });

  test.each([
    [90, "brightgreen"],
    [80, "green"],
    [70, "yellowgreen"],
    [60, "yellow"],
    [59, "red"],
  ])("colors %i percent %s", (hit, color) => {
    expect(badge([{ found: 100, hit }]).color).toBe(color);
  });

  test("refuses a part with no lines, so a broken run does not publish a number", () => {
    const parts = [
      { found: 10, hit: 5 },
      { found: 0, hit: 0 },
    ];

    expect(() => badge(parts)).toThrow("no lines");
  });
});
