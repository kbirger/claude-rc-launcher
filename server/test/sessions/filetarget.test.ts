import { describe, expect, test } from "bun:test";
import { parseFileTarget } from "../../src/sessions/filetarget";
import { HttpError } from "../../src/shared/HttpError";
import { PathRules } from "../../src/shared/PathRules";

const posix = PathRules.for("linux");
const win32 = PathRules.for("win32");

/** The status and message of the refusal, or the target. */
function parse(query: { path?: string; abs?: string }, rules = posix) {
  try {
    return parseFileTarget(query, rules);
  } catch (error) {
    if (error instanceof HttpError) return [error.status, error.message];
    throw error;
  }
}

describe("parseFileTarget", () => {
  test("a path gives a path target, also an empty one", () => {
    expect(parse({ path: "sub/a.txt" })).toEqual({ path: "sub/a.txt" });
    expect(parse({ path: "" })).toEqual({ path: "" });
  });

  test("an absolute path gives an abs target", () => {
    expect(parse({ abs: "/tmp/a.txt" })).toEqual({ abs: "/tmp/a.txt" });
  });

  test("both or neither is 400", () => {
    expect(parse({ path: "a", abs: "/a" })).toEqual([400, "give path or abs, not both"]);
    expect(parse({})).toEqual([400, "path is required"]);
  });

  test("an abs that is empty, has a control character or is over 4096 characters is invalid", () => {
    expect(parse({ abs: "/a\u0000b" })).toEqual([400, "invalid path"]);
    expect(parse({ abs: "/a\nb" })).toEqual([400, "invalid path"]);
    expect(parse({ abs: "/a\u007fb" })).toEqual([400, "invalid path"]);
    expect(parse({ abs: "/" + "a".repeat(4096) })).toEqual([400, "invalid path"]);
    expect(parse({ abs: "/" + "a".repeat(4095) })).toEqual({ abs: "/" + "a".repeat(4095) });
    expect(parse({ abs: "" })).toEqual([400, "abs must be an absolute path"]);
  });

  test("an abs that is not absolute is refused by the rules of the platform", () => {
    expect(parse({ abs: "rel/a.txt" })).toEqual([400, "abs must be an absolute path"]);
    expect(parse({ abs: "C:\\a.txt" })).toEqual([400, "abs must be an absolute path"]);
    expect(parse({ abs: "C:\\a.txt" }, win32)).toEqual({ abs: "C:\\a.txt" });
    expect(parse({ abs: "/a.txt" }, win32)).toEqual({ abs: "/a.txt" });
  });

  test("a path with a control character is not checked here: the file open refuses it", () => {
    expect(parse({ path: "a\nb" })).toEqual({ path: "a\nb" });
  });
});
