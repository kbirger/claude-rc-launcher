import { describe, expect, test } from "bun:test";
import { badge, countLines, lineRecords } from "../../scripts/ci/coverage-badge";

const record = (file: string, found: number, hit: number) =>
  `TN:\nSF:${file}\nDA:1,1\nLF:${found}\nLH:${hit}\nend_of_record\n`;

describe("countLines", () => {
  test("adds up the lines of the files under the given folders only", () => {
    const lcov = [
      record("server/src/a.ts", 10, 8),
      record("cli/src/b.ts", 5, 5),
      record("server/test/support.ts", 100, 100),
      record("scripts/version.ts", 50, 0),
    ].join("");

    expect(countLines(lcov, ["server/src/", "cli/src/"])).toEqual({ found: 15, hit: 13 });
  });
});

describe("lineRecords", () => {
  test("keeps only the line data of the chosen files, with paths from the repository root", () => {
    const lcov = [
      "TN:\nSF:src/a.ts\nFN:1,load\nFNDA:2,load\nDA:1,2\nDA:2,0\nBRDA:1,0,0,1\nLF:2\nLH:1\nend_of_record\n",
      record("test/b.ts", 1, 1),
    ].join("");

    expect(lineRecords(lcov, ["src/"], "web/")).toBe("SF:web/src/a.ts\nDA:1,2\nDA:2,0\nLF:2\nLH:1\nend_of_record\n");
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
