import { describe, expect, test } from "bun:test";
import { defaultName, instanceId, isValidName } from "../../src/instances/naming";

const cfg = (extra: { NAME_PREFIX?: string } = {}) => ({ namePrefix: extra.NAME_PREFIX ?? "" });
const item = "/srv/claude/projects/monitoring";

describe("names and ids", () => {
  test("isValidName", () => {
    expect(isValidName("myhost-monitoring_1.x")).toBe(true);
    expect(isValidName("")).toBe(false);
    expect(isValidName("a".repeat(65))).toBe(false);
    expect(isValidName("a".repeat(64))).toBe(true);
    expect(isValidName("a b")).toBe(false);
    expect(isValidName("a/b")).toBe(false);
    expect(isValidName("-x")).toBe(false);
    expect(isValidName("--dangerously-skip-permissions")).toBe(false);
    expect(isValidName("a-b")).toBe(true);
  });

  test("instanceId stable 12 hex", () => {
    expect(instanceId(item)).toMatch(/^[0-9a-f]{12}$/);
    expect(instanceId(item)).toBe(instanceId(item));
    expect(instanceId(item)).not.toBe(instanceId(item + "2"));
  });

  test("defaultName", () => {
    expect(defaultName(cfg({ NAME_PREFIX: "myhost-" }), item)).toBe("myhost-monitoring");
    expect(defaultName(cfg(), "/x/my proj é")).toBe("my-proj--");
    expect(defaultName(cfg(), "/")).toBe("claude");
    expect(defaultName(cfg(), "/x/" + "a".repeat(100))).toHaveLength(64);
    expect(isValidName(defaultName(cfg(), "/x/we ird$"))).toBe(true);
    // Windows paths: the last folder name, whichever separator is used.
    expect(defaultName(cfg(), "C:\\work\\myproj")).toBe("myproj");
    expect(defaultName(cfg({ NAME_PREFIX: "win-" }), "D:/work/myproj/")).toBe("win-myproj");
    expect(defaultName(cfg(), "\\\\server\\share\\proj")).toBe("proj");
    expect(defaultName(cfg(), "C:\\")).toBe("claude");
    // A backslash in a POSIX path is part of the folder name, as before.
    expect(defaultName(cfg(), "/x/a\\b")).toBe("a-b");
    expect(defaultName(cfg(), "/x/--dangerously-skip-permissions")).toBe("dangerously-skip-permissions");
    expect(defaultName(cfg(), "/x/---")).toBe("claude");
    expect(defaultName(cfg({ NAME_PREFIX: "-" }), "/x/p")).toBe("p");
  });
});
