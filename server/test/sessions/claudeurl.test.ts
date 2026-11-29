import { describe, expect, test } from "bun:test";
import { claudeUrlOf } from "../../src/sessions/claudeurl";

describe("claudeUrlOf", () => {
  test("claudeUrlOf turns cse_ into session_", () => {
    expect(claudeUrlOf("cse_01Tgv7v2RxEiHyrzsZwP3NqQ")).toBe("https://claude.ai/code/session_01Tgv7v2RxEiHyrzsZwP3NqQ");
  });

  test("claudeUrlOf keeps session_", () => {
    expect(claudeUrlOf("session_01Tgv7v2RxEiHyrzsZwP3NqQ")).toBe(
      "https://claude.ai/code/session_01Tgv7v2RxEiHyrzsZwP3NqQ",
    );
  });

  test("a malformed id gives no address", () => {
    expect(claudeUrlOf(undefined)).toBeUndefined();
    expect(claudeUrlOf("")).toBeUndefined();
    expect(claudeUrlOf("abc_01Tgv7v2RxEiHyrzsZwP3NqQ")).toBeUndefined();
    expect(claudeUrlOf("cse_01Tgv7v2/../x")).toBeUndefined();
    expect(claudeUrlOf("cse_short")).toBeUndefined();
    expect(claudeUrlOf("cse_" + "a".repeat(65))).toBeUndefined();
    expect(claudeUrlOf("cse_" + "a".repeat(64))).toBe("https://claude.ai/code/session_" + "a".repeat(64));
  });
});
