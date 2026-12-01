import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// The test:win script of package.json runs the tests that must pass on Windows. Every test file of the Windows driver,
// every root test file named win-*.test.ts and every test file that ends in .win.test.ts must be in that list, or a
// Windows break goes unseen.

const root = join(import.meta.dir, "..", "..");
const testDir = join(import.meta.dir);

/** Every file below a folder, as paths with forward slashes relative to the repository root. */
function filesBelow(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
}

test("test:win runs every Windows test", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const script = manifest.scripts["test:win"];
  const listed = new Set(script.split(/\s+/));
  const windows = filesBelow(testDir).filter(
    (file) =>
      (file.startsWith("server/test/platform/windows/") && file.endsWith(".test.ts")) ||
      /^server\/test\/win-[^/]*\.test\.ts$/.test(file) ||
      file.endsWith(".win.test.ts"),
  );

  expect(windows.length).toBeGreaterThan(0);
  expect(windows.filter((file) => !listed.has(file))).toEqual([]);
});
