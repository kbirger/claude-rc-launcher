import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBinary, LINUX_MARKERS, WINDOWS_MARKERS } from "../../scripts/ci/binary-markers";

const dirs: string[] = [];

function binary(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "markers-"));
  dirs.push(dir);
  const file = join(dir, "bin");
  writeFileSync(file, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(content), Buffer.from([255, 0])]));
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("checkBinary", () => {
  test("the markers are the strings of the code of each platform", () => {
    expect(WINDOWS_MARKERS).toEqual(["reg.exe", "openssh-ssh-agent"]);
    expect(LINUX_MARKERS).toEqual(["--collect", "loginctl", "/usr/bin/setpriv"]);
  });

  test("a Linux binary with every Linux marker and no Windows marker passes", () => {
    expect(checkBinary("linux", binary("--collect and loginctl and /usr/bin/setpriv"))).toEqual([]);
  });

  test("a Linux binary names each Windows marker that it holds", () => {
    expect(checkBinary("linux", binary("--collect loginctl /usr/bin/setpriv x reg.exe y"))).toEqual([
      expect.stringContaining("contains reg.exe") as string,
    ]);
  });

  test("a Linux binary names each Linux marker that is missing", () => {
    expect(checkBinary("linux", binary("only --collect and /usr/bin/setpriv"))).toEqual([
      expect.stringContaining("does not contain loginctl") as string,
    ]);
  });

  test("a Windows binary with every Windows marker and no Linux marker passes", () => {
    expect(checkBinary("windows", binary("reg.exe and openssh-ssh-agent"))).toEqual([]);
  });

  test("a Windows binary names each Windows marker that is missing", () => {
    expect(checkBinary("windows", binary("only reg.exe"))).toEqual([
      expect.stringContaining("does not contain openssh-ssh-agent") as string,
    ]);
  });

  test("a Windows binary names each Linux marker that it holds", () => {
    expect(checkBinary("windows", binary("reg.exe openssh-ssh-agent loginctl"))).toEqual([
      expect.stringContaining("contains loginctl") as string,
    ]);
  });

  test("a missing or empty file fails for both kinds", () => {
    const empty = binary("");
    writeFileSync(empty, "");

    for (const kind of ["linux", "windows"] as const) {
      expect(checkBinary(kind, join(tmpdir(), "no-such-binary-markers-file"))).toEqual([
        expect.stringContaining("is missing or empty") as string,
      ]);
      expect(checkBinary(kind, empty)).toEqual([expect.stringContaining("is missing or empty") as string]);
    }
  });
});
