import { describe, expect, test } from "bun:test";
import { liveOf } from "../../src/sessions/InstanceSessions";

describe("liveOf", () => {
  test("liveOf copies background", () => {
    expect(liveOf({ remoteControl: false, background: true })).toEqual({ remoteControl: false, background: true });
  });

  test("liveOf leaves out a background that is not true", () => {
    expect("background" in liveOf({ remoteControl: true, status: "idle" })).toBe(false);
    expect("background" in liveOf({ remoteControl: true, background: undefined })).toBe(false);
  });
});
