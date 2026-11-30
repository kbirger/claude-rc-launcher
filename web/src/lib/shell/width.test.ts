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
