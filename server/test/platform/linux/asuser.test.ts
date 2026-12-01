import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSetpriv, setprivWrap, withDirOwner } from "../../../src/platform/linux/asuser";
import type { Identity } from "../../../src/shared/asuser";
import { asUser } from "../../../src/shared/asuser";

describe("setprivWrap", () => {
  test("wraps a command in setpriv with the uid and gid", () => {
    expect(setprivWrap(1000, 1000, () => "/usr/bin/setpriv")("git", ["status"])).toEqual({
      cmd: "/usr/bin/setpriv",
      args: ["--reuid", "1000", "--regid", "1000", "--init-groups", "--", "git", "status"],
    });
  });

  test("with no setpriv it fails clearly", () => {
    expect(() => setprivWrap(1000, 1000, () => undefined)("git", [])).toThrow("setpriv is not installed");
  });

  test("it looks for setpriv when it wraps a command, not when it is built", () => {
    let looks = 0;
    const wrap = setprivWrap(1, 2, () => (looks++, "/usr/bin/setpriv"));
    expect(looks).toBe(0);
    wrap("git", []);
    expect(looks).toBe(1);
  });

  test("asUser with this switch wraps in setpriv with uid and gid", () => {
    const user = asUser(
      { home: "/home/u", path: "/usr/bin", uid: 1001, gid: 1002, wrap: setprivWrap(1001, 1002) },
      "git",
      ["clone", "x"],
    );
    expect(user.cmd).toMatch(/^\/(usr\/)?s?bin\/setpriv$/);
    expect(user.args).toEqual(["--reuid", "1001", "--regid", "1002", "--init-groups", "--", "git", "clone", "x"]);
  });

  test("the setpriv command is an absolute path from a fixed list", () => {
    const user = setprivWrap(1, 2)("git", []);
    expect(user.cmd.startsWith("/")).toBe(true);
    expect(["/usr/bin/setpriv", "/bin/setpriv", "/usr/sbin/setpriv", "/sbin/setpriv"]).toContain(user.cmd);
  });

  test("a setpriv planted in the home of the user is never chosen", () => {
    const home = mkdtempSync(join(tmpdir(), "rc-asuser-"));

    try {
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      const planted = join(home, ".local", "bin", "setpriv");
      writeFileSync(planted, "#!/bin/sh\n");
      chmodSync(planted, 0o755);
      const user = asUser(
        { home, path: `${home}/.local/bin:/usr/bin`, uid: 1, gid: 2, wrap: setprivWrap(1, 2) },
        "git",
        [],
      );
      expect(user.cmd).not.toContain(home);
      expect(user.cmd.startsWith("/")).toBe(true);
      // Even when the user PATH is the only place that has one, the finder never reads it.
      expect(findSetpriv(() => false)).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("findSetpriv takes the first candidate that exists, in the fixed order", () => {
    expect(findSetpriv((path) => path === "/bin/setpriv")).toBe("/bin/setpriv");
    expect(findSetpriv((path) => path !== "")).toBe("/usr/bin/setpriv");
  });

  test("when no setpriv is found the helper fails clearly", () => {
    expect(() => setprivWrap(1, 2)("git", [])).not.toThrow();
    expect(() => setprivWrap(1, 2, () => undefined)("git", [])).toThrow("setpriv is not installed");
  });
});

describe("withDirOwner", () => {
  const base = (id: Identity) => () => Promise.resolve(id);

  test("an identity without uid gets the dir owner and a setpriv switch", async () => {
    const identityFor = withDirOwner(base({ home: "/var/lib/svc", path: "/usr/bin" }), () =>
      Promise.resolve({ uid: 999, gid: 998 }),
    );
    const id = await identityFor(undefined);
    expect({ home: id.home, path: id.path, uid: id.uid, gid: id.gid }).toEqual({
      home: "/var/lib/svc",
      path: "/usr/bin",
      uid: 999,
      gid: 998,
    });
    const user = asUser(id, "gh", ["api"]);
    expect(user.cmd).toMatch(/\/setpriv$/);
    expect(user.args).toEqual(["--reuid", "999", "--regid", "998", "--init-groups", "--", "gh", "api"]);
  });

  test("an identity with uid is given as it is", async () => {
    const own: Identity = {
      home: "/home/alice",
      path: "/usr/bin",
      uid: 1000,
      gid: 1001,
      wrap: setprivWrap(1000, 1001),
    };
    const identityFor = withDirOwner(base(own), () => Promise.resolve({ uid: 999, gid: 998 }));
    expect(await identityFor("alice")).toBe(own);
  });

  test("with no dir owner the identity runs as the node itself", async () => {
    const identityFor = withDirOwner(base({ home: "/root", path: "/usr/bin" }), () => Promise.resolve(undefined));
    expect(await identityFor(undefined)).toEqual({ home: "/root", path: "/usr/bin" });
  });

  test("an error of the base identity is not hidden", async () => {
    const identityFor = withDirOwner(
      () => Promise.reject(new Error("unknown user")),
      () => Promise.resolve({ uid: 1, gid: 1 }),
    );
    const error = await identityFor("nobody").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("unknown user");
  });
});
