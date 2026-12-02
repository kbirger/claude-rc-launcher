import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinuxElevateMachine } from "../../../src/platform/linux/LinuxElevateMachine";
import { rejectsWith } from "../../support";

// Real files in a temporary folder. The machine never runs the real visudo: the test gives `run`.

let folder: string;
let calls: string[][];
const machine = () =>
  new LinuxElevateMachine({
    isRoot: () => false,
    findVisudo: () => "/usr/sbin/visudo",
    run: (cmd) => {
      calls.push(cmd);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "elevate-machine-"));
  calls = [];
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe("LinuxElevateMachine", () => {
  test("writeTemp makes the folder, sets the mode and gives a name with a dot after the file name", async () => {
    const path = join(folder, "etc", "claude-rc-elevate");
    const temp = await machine().writeTemp(path, "data", 0o440);
    expect(temp.startsWith(`${path}.`)).toBe(true);
    expect(statSync(temp).mode & 0o777).toBe(0o440);
    expect(readFileSync(temp, "utf8")).toBe("data");
    expect(existsSync(path)).toBe(false);
  });

  test("rename moves the temporary file into place, and a link at the target is refused", async () => {
    const path = join(folder, "file");
    const temp = await machine().writeTemp(path, "data", 0o644);
    await machine().rename(temp, path);
    expect(readdirSync(folder)).toEqual(["file"]);
    const other = await machine().writeTemp(join(folder, "other"), "x", 0o644);
    symlinkSync("/etc/passwd", join(folder, "other"));
    await rejectsWith(machine().rename(other, join(folder, "other")), "symbolic link");
  });

  test("a folder that is a link is refused", async () => {
    const real = join(folder, "real");
    await machine().ensureDir(real, 0o755);
    symlinkSync(real, join(folder, "link"));
    await rejectsWith(machine().writeTemp(join(folder, "link", "file"), "x", 0o644), "symbolic link");
  });

  test("ensureDir sets the mode, and stat reports it", async () => {
    const path = join(folder, "state");
    await machine().ensureDir(path, 0o700);
    expect(await machine().stat(path)).toMatchObject({ kind: "dir", mode: 0o700 });
    expect(await machine().stat(join(folder, "none"))).toBeUndefined();
  });

  test("removeFile removes, and a missing path is no error", async () => {
    const temp = await machine().writeTemp(join(folder, "used"), "x", 0o600);
    await machine().removeFile(temp);
    await machine().removeFile(temp);
    expect(existsSync(temp)).toBe(false);
  });

  test("readNoFollow reads a regular file with the stat of the open file", async () => {
    const temp = await machine().writeTemp(join(folder, "helper"), "abc", 0o755);
    const read = await machine().readNoFollow(temp);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;
    expect(new TextDecoder().decode(read.data)).toBe("abc");
    expect(read.stat).toMatchObject({ kind: "file", mode: 0o755, uid: process.getuid?.() });
  });

  test("readNoFollow reports a link, a missing file and a folder", async () => {
    const temp = await machine().writeTemp(join(folder, "helper"), "abc", 0o755);
    symlinkSync(temp, join(folder, "link"));
    expect(await machine().readNoFollow(join(folder, "link"))).toEqual({ kind: "link" });
    expect(await machine().readNoFollow(join(folder, "none"))).toEqual({ kind: "missing" });
    const folderRead = await machine().readNoFollow(folder);
    expect(folderRead).toMatchObject({ kind: "ok", stat: { kind: "dir" } });
  });

  test("stat reports a link as a link", async () => {
    const temp = await machine().writeTemp(join(folder, "helper"), "abc", 0o755);
    symlinkSync(temp, join(folder, "link"));
    expect(await machine().stat(join(folder, "link"))).toMatchObject({ kind: "link" });
  });

  test("readFile gives the bytes, or undefined for a missing file", async () => {
    const temp = await machine().writeTemp(join(folder, "file"), "abc", 0o644);
    expect(new TextDecoder().decode(await machine().readFile(temp))).toBe("abc");
    expect(await machine().readFile(join(folder, "none"))).toBeUndefined();
  });

  test("visudo runs `-cf <file>` or `-c`", async () => {
    await machine().visudo("/tmp/x");
    await machine().visudo();
    const [first, second] = calls;
    expect(first.slice(1)).toEqual(["-cf", "/tmp/x"]);
    expect(second.slice(1)).toEqual(["-c"]);
  });

  test("the default run refuses to start a command under test", async () => {
    const real = new LinuxElevateMachine({ findVisudo: () => "/usr/sbin/visudo" });
    await rejectsWith(real.visudo(), "does not run under test");
  });
});
