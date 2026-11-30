import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMarkers, WINDOWS_MARKERS } from "../../scripts/ci/binary-markers";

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

describe("checkMarkers", () => {
  test("the markers are the strings of the Windows code", () => {
    expect(WINDOWS_MARKERS).toEqual(["reg.exe", "openssh-ssh-agent"]);
  });

  test("absent passes for a binary without the markers", () => {
    expect(checkMarkers("absent", binary("plain linux code"))).toEqual([]);
  });

  test("absent names each marker that is in the binary", () => {
    expect(checkMarkers("absent", binary("x reg.exe y"))).toEqual([
      expect.stringContaining("contains reg.exe"),
    ]);
  });

  test("present passes for a binary with every marker", () => {
    expect(checkMarkers("present", binary("reg.exe and openssh-ssh-agent"))).toEqual([]);
  });

  test("present names each marker that is missing", () => {
    expect(checkMarkers("present", binary("only reg.exe"))).toEqual([
      expect.stringContaining("does not contain openssh-ssh-agent"),
    ]);
  });

  test("a missing or empty file fails in both modes", () => {
    const empty = binary("");
    writeFileSync(empty, "");
    for (const mode of ["absent", "present"] as const) {
      expect(checkMarkers(mode, join(tmpdir(), "no-such-binary-markers-file"))).toEqual([
        expect.stringContaining("is missing or empty"),
      ]);
      expect(checkMarkers(mode, empty)).toEqual([expect.stringContaining("is missing or empty")]);
    }
  });
});
