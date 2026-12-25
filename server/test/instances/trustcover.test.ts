import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isTrustCovered } from "../../src/instances/trustcover";

let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "trustcover-"));
  await mkdir(join(base, "plain", "deep"), { recursive: true });
  await mkdir(join(base, "repo", ".git"), { recursive: true });
  await mkdir(join(base, "repo", "sub", "deep"), { recursive: true });
  await mkdir(join(base, "repo", "nested", ".git"), { recursive: true });
  await mkdir(join(base, "linked"));
  // A worktree or a submodule has a .git file. What it points at does not matter.
  await writeFile(join(base, "linked", ".git"), "gitdir: /nowhere\n");
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Whether `folder` is covered when only `trusted` has an accepted entry. Both are below the base. */
const covered = (trusted: string, folder: string) =>
  isTrustCovered(
    { projects: { [join(base, trusted)]: { hasTrustDialogAccepted: true } } },
    join(base, folder),
    dirname,
  );

// Each row is what `claude` 2.1.358 did in the same layout: no trust dialog (true) or the dialog (false).
describe("isTrustCovered follows claude", () => {
  test.each([
    ["the folder itself", "plain", "plain", true],
    ["a plain folder below a trusted one", "", "plain/deep", true],
    ["a repository with its own entry", "repo", "repo", true],
    ["a repository below a trusted folder", "", "repo", false],
    ["a folder in a repository below a trusted folder", "", "repo/sub", false],
    ["a folder in a trusted repository", "repo", "repo/sub", true],
    ["a folder below a trusted folder of a repository", "repo/sub", "repo/sub/deep", true],
    ["a repository in a trusted repository", "repo", "repo/nested", false],
    ["a worktree or submodule below a trusted folder", "", "linked", false],
    ["a worktree or submodule with its own entry", "linked", "linked", true],
    ["a sibling", "plain", "repo", false],
  ])("%s", async (_label, trusted, folder, expected) => {
    expect(await covered(trusted, folder)).toBe(expected);
  });

  test("a folder that is gone is judged by its entries only", async () => {
    expect(await covered("", "gone/deep")).toBe(true);
  });
});
