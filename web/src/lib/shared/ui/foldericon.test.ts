import { expect, test } from "vitest";
import { iconKind } from "./foldericon";

test("iconKind maps a missing or unknown kind to folder", () => {
  expect(iconKind({})).toBe("folder");
  expect(iconKind({ kind: "x" as never })).toBe("folder");
  expect(iconKind({ kind: "git" })).toBe("git");
  expect(iconKind({ kind: "github" })).toBe("github");
});
