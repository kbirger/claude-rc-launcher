import { expect, test } from "vitest";
import { sudoResult } from "./result";

test("approved is a success", () => {
  expect(sudoResult("approved")).toEqual({ ok: true, text: "Sudo request approved. The command runs now." });
});

test("each failure code has a fixed text", () => {
  for (const code of ["ended", "sign-in", "gone", "no-ticket", "off", "failed"]) {
    const result = sudoResult(code);
    expect(result?.ok).toBe(false);
    expect(result?.text).toMatch(/^Not approved: /);
  }
});

test("no code, an unknown code or an inherited name gives nothing", () => {
  expect(sudoResult(null)).toBeUndefined();
  expect(sudoResult(undefined)).toBeUndefined();
  expect(sudoResult("<b>hi</b>")).toBeUndefined();
  expect(sudoResult("toString")).toBeUndefined();
});
