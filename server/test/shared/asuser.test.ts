import { describe, expect, test } from "bun:test";
import { asUser } from "../../src/shared/asuser";

describe("asUser", () => {
  test("passes through without uid", () => {
    const user = asUser({ home: "/home/u", path: "/usr/bin" }, "git", ["a"]);
    expect(user.cmd).toBe("git");
    expect(user.args).toEqual(["a"]);
  });
  test("env is exact", () => {
    const user = asUser({ home: "/home/u", path: "/usr/bin" }, "git", []);
    expect(user.env).toEqual({
      HOME: "/home/u",
      PATH: "/usr/bin",
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      LANG: "C.UTF-8",
    });
  });

  test("an identity with uid and gid but no user switch fails closed", () => {
    expect(() => asUser({ home: "/h", path: "/p", uid: 1000, gid: 1000 }, "git", [])).toThrow(
      "the node has no user switch",
    );
  });

  test("an identity with only a uid or only a gid also fails closed", () => {
    expect(() => asUser({ home: "/h", path: "/p", uid: 1000 }, "git", [])).toThrow("the node has no user switch");
    expect(() => asUser({ home: "/h", path: "/p", gid: 1000 }, "git", [])).toThrow("the node has no user switch");
    // A switch does not make a half identity whole.
    const wrap = (cmd: string, args: string[]) => ({ cmd: "W", args: [cmd, ...args] });
    expect(() => asUser({ home: "/h", path: "/p", uid: 1000, wrap }, "git", [])).toThrow("the node has no user switch");
  });

  test("an identity with a user switch runs the wrapped command, with the same env", () => {
    const user = asUser(
      { home: "/h", path: "/p", uid: 1000, gid: 1000, wrap: (cmd, args) => ({ cmd: "W", args: [cmd, ...args] }) },
      "git",
      [],
    );
    expect({ cmd: user.cmd, args: user.args }).toEqual({ cmd: "W", args: ["git"] });
    expect(user.env.HOME).toBe("/h");
    expect(user.env.PATH).toBe("/p");
  });
});
