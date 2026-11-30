import { expect, test } from "bun:test";
import { PathRules } from "../../src/shared/PathRules";

test("win32 rules fold the case", () => {
  const rules = PathRules.for("win32");
  expect(rules.within("C:\\Users\\A\\x", "c:\\users\\a")).toBe(true);
  expect(rules.same("C:\\A", "c:\\a")).toBe(true);
  expect(rules.split("a\\b/c")).toEqual(["a", "b", "c"]);
});

test("posix rules keep the case", () => {
  const rules = PathRules.for("linux");
  expect(rules.within("/home/A/x", "/home/a")).toBe(false);
  expect(rules.within("/home/ab", "/home/a")).toBe(false);
  expect(rules.within("/home/a", "/home/a/")).toBe(true);
  expect(rules.split("a\\b/c")).toEqual(["a\\b", "c"]);
});

test("an unknown platform gets the posix rules", () => {
  expect(PathRules.for("darwin").family).toBe("posix");
});

test("the two instances are shared and frozen", () => {
  expect(PathRules.for("win32")).toBe(PathRules.for("win32"));
  expect(PathRules.for("linux")).toBe(PathRules.for("darwin"));
  expect(Object.isFrozen(PathRules.for("win32"))).toBe(true);
});

test("the rules name the separator and the family", () => {
  expect(PathRules.for("win32").sep).toBe("\\");
  expect(PathRules.for("linux").sep).toBe("/");
  expect(PathRules.for("win32").isAbsolute("C:\\a")).toBe(true);
  expect(PathRules.for("linux").isAbsolute("C:\\a")).toBe(false);
  expect(PathRules.for("win32").join("a", "b")).toBe("a\\b");
  expect(PathRules.for("linux").basename("/a/b")).toBe("b");
});

test("an empty target is within no root", () => {
  for (const name of ["linux", "win32"] as const) {
    const rules = PathRules.for(name);
    expect(rules.within("", rules.sep)).toBe(false);
    expect(rules.within("", "")).toBe(false);
  }

  expect(PathRules.for("linux").within("", "/home/a")).toBe(false);
  expect(PathRules.for("win32").within("", "C:\\")).toBe(false);
});

test("a win32 root with a trailing separator holds itself and its children", () => {
  const rules = PathRules.for("win32");
  expect(rules.within("C:\\a\\x", "C:\\a\\")).toBe(true);
  expect(rules.within("C:\\a", "C:\\a\\")).toBe(true);
  expect(rules.within("C:\\", "C:\\")).toBe(true);
  expect(rules.within("C:\\a", "C:\\")).toBe(true);
  expect(rules.within("D:\\a", "C:\\")).toBe(false);
});
