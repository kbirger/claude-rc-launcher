import { describe, expect, test } from "bun:test";
import { windowsDataDir } from "../../../src/platform/windows/config";

describe("windowsDataDir", () => {
  test("falls back to C:\\ProgramData when the variable is not set", () => {
    expect(windowsDataDir({})).toBe("C:\\ProgramData\\claude-rc-launcher");
  });

  test("uses the ProgramData variable when it is set", () => {
    expect(windowsDataDir({ ProgramData: "D:\\Data" })).toBe("D:\\Data\\claude-rc-launcher");
  });
});
