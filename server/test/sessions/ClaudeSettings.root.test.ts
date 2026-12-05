import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSettings } from "../../src/sessions/ClaudeSettings";

const win = process.platform === "win32";
const me = process.getuid?.() ?? 0;

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "gitroot-")));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The local file of a session folder: its path and, for an unknown path, the reason. */
async function localOf(root: string, ownerUid?: number) {
  const settings = await ClaudeSettings.forSession({ home, root, ownerUid, platform: "win32" });
  const local = defined(settings.file("local"));
  return { path: local.path, reason: (await local.read()).reason };
}

function defined<Value>(value: Value | undefined): Value {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

describe("the git root of a session folder", () => {
  test("a .git folder at the session folder puts the local file there", async () => {
    const root = join(home, "proj");
    await mkdir(join(root, ".git"), { recursive: true });
    expect((await localOf(root)).path).toBe(join(root, ".claude", "settings.local.json"));
  });

  test("the walk goes up through several folders to the nearest .git folder", async () => {
    const repo = join(home, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, "a", "b", "c"), { recursive: true });
    await mkdir(join(repo, "a", ".git"));
    const deep = await localOf(join(repo, "a", "b", "c"));
    expect(deep.path).toBe(join(repo, "a", ".claude", "settings.local.json"));
  });

  test("the walk stops at the home folder, also when home has a .git folder", async () => {
    await mkdir(join(home, ".git"));
    await mkdir(join(home, "proj"));
    expect(await localOf(join(home, "proj"))).toEqual({
      path: null,
      reason: "no git repository below the home folder",
    });
    expect((await localOf(home)).reason).toBe("no git repository below the home folder");
  });

  test("a folder outside the home walks to the file system root and finds nothing", async () => {
    const settings = await ClaudeSettings.forSession({ home: join(home, "elsewhere"), root: home, platform: "win32" });
    const local = defined(settings.file("local"));
    expect(local.path).toBeNull();
    expect((await local.read()).reason).toBe("no git repository found");
  });

  test("a .git file is a work tree", async () => {
    const root = join(home, "wt");
    await mkdir(root);
    await writeFile(join(root, ".git"), "gitdir: /elsewhere");
    expect(await localOf(root)).toEqual({ path: null, reason: "this is a git work tree" });
  });

  test("a session folder that cannot be read has its own reason", async () => {
    expect(await localOf(join(home, "missing"))).toEqual({ path: null, reason: "the session folder cannot be read" });
  });

  test.skipIf(win)("a folder that is a symlink, on the way to the git root, is refused", async () => {
    await mkdir(join(home, "real", ".git"), { recursive: true });
    await symlink(join(home, "real"), join(home, "link"));
    expect(await localOf(join(home, "link"))).toEqual({
      path: null,
      reason: "a folder on the way to the git root is a symlink",
    });
  });

  test.skipIf(win)("a .git entry that is a symlink is refused", async () => {
    const root = join(home, "proj");
    await mkdir(join(root, "target"), { recursive: true });
    await symlink(join(root, "target"), join(root, ".git"));
    expect(await localOf(root)).toEqual({ path: null, reason: "the .git entry is a symlink" });
  });

  test.skipIf(win)("a git root of another owner is refused when the owner is known", async () => {
    const root = join(home, "proj");
    await mkdir(join(root, ".git"), { recursive: true });
    expect(await localOf(root, me + 1)).toEqual({ path: null, reason: "the git root is owned by another user" });
    expect((await localOf(root, me)).path).toBe(join(root, ".claude", "settings.local.json"));
  });
});
