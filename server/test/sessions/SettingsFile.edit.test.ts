import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SettingsError, SettingsFile } from "../../src/sessions/SettingsFile";
import type { Layer } from "../../src/sessions/SettingsFile";
import { HostPlatform } from "../../src/shared/HostPlatform";

const win = process.platform === "win32";
const me = process.getuid?.() ?? 0;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "settings-edit-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** The status and the message of a refused edit, or the layer when it worked. */
async function outcome(promise: Promise<Layer>): Promise<[number | string, string]> {
  try {
    await promise;
    return ["ok", ""];
  } catch (error) {
    if (error instanceof SettingsError) return [error.status, error.message];
    throw error;
  }
}

const settingsPath = () => join(home, ".claude", "settings.json");
const add = (file: SettingsFile, expectedHash: string | null = null) =>
  file.addRule({ list: "allow", raw: "Read", expectedHash });
const own = () => new SettingsFile("user", settingsPath(), { isRoot: () => false });

describe("SettingsFile edit refusals, with status and message", () => {
  test("a scope that is read-only gives 403 with its name, and an unknown path gives 403 with the reason", async () => {
    const path = join(home, "x.json");
    await put(path, "{}");
    expect(await outcome(add(new SettingsFile("managed", path)))).toEqual([
      403,
      "the managed settings file is read-only",
    ]);
    expect(await outcome(add(new SettingsFile("legacy-local", path)))).toEqual([
      403,
      "the legacy-local settings file is read-only",
    ]);
    expect(await outcome(add(new SettingsFile("local", null)))).toEqual([403, "the path is not known"]);
    const reason = "no git folder";
    expect(await outcome(add(new SettingsFile("local", null, { unknownReason: reason })))).toEqual([403, reason]);
  });

  test("a file that is not valid JSON or not an object gives 422 with the reason, and is not changed", async () => {
    await put(settingsPath(), "{ nope");
    expect(await outcome(add(own()))).toEqual([422, "the file cannot be edited: it is not valid JSON"]);
    expect(await readFile(settingsPath(), "utf8")).toBe("{ nope");
    await put(settingsPath(), "[1]");
    expect(await outcome(add(own()))).toEqual([422, "the file cannot be edited: it is not a JSON object"]);
    await put(settingsPath(), "null");
    expect(await outcome(add(own()))).toEqual([422, "the file cannot be edited: it is not a JSON object"]);
    expect(await readFile(settingsPath(), "utf8")).toBe("null");
  });

  test("a file that cannot be read gives 422 with the reason of the read", async () => {
    await mkdir(settingsPath(), { recursive: true });
    const [status, message] = await outcome(add(own()));
    expect(status).toBe(422);
    expect(message.startsWith("the file cannot be edited: ")).toBe(true);
    const read = await own().read();
    expect(message).toBe(`the file cannot be edited: ${read.reason}`);
  });

  test("a file the change cannot handle gives 422 with the message of the change", async () => {
    await put(settingsPath(), '{"permissions":{"allow":"x"}}');
    const hash = (await own().read()).hash ?? null;
    const [status, message] = await outcome(add(own(), hash));
    expect(status).toBe(422);
    expect(message.startsWith("the file cannot be edited: ")).toBe(true);
    expect(message.length).toBeGreaterThan("the file cannot be edited: ".length);
    expect(await readFile(settingsPath(), "utf8")).toBe('{"permissions":{"allow":"x"}}');
  });

  test("the hash is checked before the change: null for a file, and a hash for a missing file, give 409", async () => {
    await put(settingsPath(), "{}");
    expect(await outcome(add(own(), null))).toEqual([409, "the file changed since it was read"]);
    expect(await outcome(add(own(), "0".repeat(64)))).toEqual([409, "the file changed since it was read"]);
    await rm(settingsPath());
    expect(await outcome(add(own(), "0".repeat(64)))).toEqual([409, "the file changed since it was read"]);
  });

  test("a rule that is not in the file gives 404 and the file is not written", async () => {
    await put(settingsPath(), '{"permissions":{"allow":["Read"]}}');
    const hash = (await own().read()).hash ?? "";
    const before = await lstat(settingsPath());
    const out = await outcome(own().removeRule({ list: "deny", raw: "Read", expectedHash: hash }));
    expect(out).toEqual([404, "the rule is not in the file"]);
    expect((await lstat(settingsPath())).mtimeMs).toBe(before.mtimeMs);
  });

  test("a file that changes between the read and the write gives 409", async () => {
    // The chown of the new folder runs between the read and the write: the file appears there.
    const file = new SettingsFile("user", settingsPath(), {
      ownerUid: me,
      isRoot: () => true,
      chown: async () => {
        await writeFile(settingsPath(), "{}");
      },
    });
    expect(await outcome(add(file))).toEqual([409, "the file changed since it was read"]);
    expect(await readFile(settingsPath(), "utf8")).toBe("{}");
  });

  test("a folder that another user owns gives 403 with the reason of the write", async () => {
    await mkdir(dirname(settingsPath()), { recursive: true });
    const file = new SettingsFile("user", settingsPath(), { ownerUid: me + 1, isRoot: () => false });
    expect(await outcome(add(file))).toEqual([403, "its folder is owned by another user"]);
    expect(await lstat(settingsPath()).catch(() => null)).toBeNull();
  });
});

describe("SettingsFile what a write leaves", () => {
  test.skipIf(win)("a new file has mode 600 and no temp file stays", async () => {
    await add(own());
    expect((await lstat(settingsPath())).mode & 0o777).toBe(0o600);
    expect(await readdir(dirname(settingsPath()))).toEqual(["settings.json"]);
  });

  test.skipIf(win)("an existing file keeps its mode", async () => {
    await put(settingsPath(), "{}");
    await chmod(settingsPath(), 0o644);
    const hash = (await own().read()).hash ?? null;
    await add(own(), hash);
    expect((await lstat(settingsPath())).mode & 0o777).toBe(0o644);
  });

  test("a rule added to a missing file gives a layer with that rule, the file hash and the scope", async () => {
    const layer = await add(own());
    expect(layer.state).toBe("ok");
    expect(layer.rules.map((rule) => [rule.raw, rule.scope])).toEqual([["Read", "user"]]);
    expect(layer.hash).toBeDefined();
  });
});

describe("SettingsFile the folder step, with status and message", () => {
  const file = (options: ConstructorParameters<typeof SettingsFile>[2]) =>
    new SettingsFile("user", settingsPath(), options);

  test("a missing parent folder and a parent that is a file give 403 not a real folder", async () => {
    const message = "its folder is not a real folder";
    const missing = new SettingsFile("user", join(home, "nope", ".claude", "settings.json"), { ownerUid: me });
    expect(await outcome(add(missing))).toEqual([403, message]);
    await writeFile(join(home, "plain"), "x");
    const plain = new SettingsFile("user", join(home, "plain", ".claude", "settings.json"), { ownerUid: me });
    expect(await outcome(add(plain))).toEqual([403, message]);
  });

  test("a root node with no known owner gives 403 and makes no folder", async () => {
    expect(await outcome(add(file({ isRoot: () => true })))).toEqual([403, "the owner of the folder is not known"]);
    expect(await lstat(dirname(settingsPath())).catch(() => null)).toBeNull();
  });

  test("a parent that another user owns gives 403 and makes no folder", async () => {
    expect(await outcome(add(file({ ownerUid: me + 1 })))).toEqual([403, "its folder is owned by another user"]);
    expect(await lstat(dirname(settingsPath())).catch(() => null)).toBeNull();
  });

  test("a folder that fails the check after mkdir gives 403 not safe, and only that folder is removed", async () => {
    await mkdir(join(home, "keep"));
    const host = HostPlatform.of("linux").with({ fdPath: () => Promise.resolve("/elsewhere") });
    const checked = file({ ownerUid: me, isRoot: () => false, host });
    expect(await outcome(add(checked))).toEqual([403, "its folder is not safe to use"]);
    expect(await lstat(dirname(settingsPath())).catch(() => null)).toBeNull();
    expect((await lstat(join(home, "keep"))).isDirectory()).toBe(true);
  });

  test.skipIf(win)("the folder is made with mode 700 and is the folder of the file", async () => {
    await add(own());
    expect((await lstat(dirname(settingsPath()))).mode & 0o777).toBe(0o700);
  });

  test("an existing folder is not made again and not touched", async () => {
    await mkdir(dirname(settingsPath()), { recursive: true });
    await writeFile(join(dirname(settingsPath()), "other.txt"), "keep");
    await add(own());
    expect((await readdir(dirname(settingsPath()))).sort()).toEqual(["other.txt", "settings.json"]);
  });

  test("an existing file does not run the folder step, even for a node that is root with no known owner", async () => {
    await put(settingsPath(), "{}");
    const hash = (await own().read()).hash ?? null;
    const root = file({ isRoot: () => true });
    expect((await outcome(add(root, hash)))[0]).toBe(403);
    expect(await readFile(settingsPath(), "utf8")).toBe("{}");
  });
});
