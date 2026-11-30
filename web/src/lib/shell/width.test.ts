import { expect, test } from "vitest";
import { columnClass } from "./width";

test("a wide page gets the wide column", () => {
  expect(columnClass("wide")).toContain("max-w-[96rem]");
  expect(columnClass("wide")).not.toContain("max-w-[720px]");
});

test("a page without a width keeps the 720px column", () => {
  expect(columnClass(undefined)).toContain("max-w-[720px]");
  expect(columnClass(undefined)).not.toContain("max-w-[96rem]");
});

test("both columns keep the room of the bottom bar in a CSS variable", () => {
  for (const width of ["wide", undefined] as const) {
    expect(columnClass(width)).toContain("pb-(--nav-room)");
    expect(columnClass(width)).not.toContain("6.5rem");
  }
});
