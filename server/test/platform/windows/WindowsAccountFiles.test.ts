// The swap is a fake that fails as `ReplaceFileW` can, so these tests run on every system.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Replacement } from "../../../src/platform/windows/replacefile";
import { WindowsAccountFiles } from "../../../src/platform/windows/WindowsAccountFiles";

let folder: string;
let staged: string;
let path: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "rc-account-files-"));
  staged = join(folder, ".new-1");
  path = join(folder, "config");
  writeFileSync(staged, "new");
  writeFileSync(path, "old");
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

function replace(swap: (files: Replacement) => void): Promise<void> {
  const files = new WindowsAccountFiles({
    sid: () => "S-1-5-21-1",
    icacls: () => Promise.reject(new Error("not used")),
    swap: async (names) => {
      await Promise.resolve();
      swap(names);
    },
  });
  return files.replace(staged, path);
}

test("a swap that works leaves no backup", async () => {
  await replace((files) => {
    renameSync(files.path, files.backup);
    renameSync(files.staged, files.path);
  });
  expect(readdirSync(folder)).toEqual(["config"]);
  expect(readFileSync(path, "utf8")).toBe("new");
});

test("a swap that fails after it moved the old file puts that file back", async () => {
  const failed = replace((files) => {
    renameSync(files.path, files.backup);
    throw new Error("Windows error 1177");
  });
  expect(await failed.catch(String)).toContain("Windows error 1177");
  expect(readFileSync(path, "utf8")).toBe("old");
  expect(readdirSync(folder).sort()).toEqual([".new-1", "config"]);
});

test("a swap that fails before it changed anything leaves the old file", async () => {
  const failed = replace(() => {
    throw new Error("Windows error 1175");
  });
  expect(await failed.catch(String)).toContain("Windows error 1175");
  expect(readFileSync(path, "utf8")).toBe("old");
});

test("a file that is not there yet needs no swap", async () => {
  rmSync(path);
  await replace(() => {
    throw new Error("not used");
  });
  expect(readFileSync(path, "utf8")).toBe("new");
});
