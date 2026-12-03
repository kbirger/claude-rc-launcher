import { describe, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "../../../src/config/parse";
import {
  assertRootOnlyFolder,
  realUpdateEnv,
  registryStat,
  trustedClientCheck,
} from "../../../src/platform/linux/updateenv";
import { VERSION } from "../../../src/shared/version";
import { defined } from "../../support";

describe("realUpdateEnv", () => {
  test("the authentik settings and the blueprint io are there only on the authentik host", () => {
    const settings = { folder: "/opt/ak/claude-rc", url: "https://auth.example.com", tokenFile: "/etc/t" };
    const host = realUpdateEnv({ serviceHome: "/root", scope: "system", authentik: settings });
    expect(host.authentik).toEqual(settings);
    expect(host.blueprintIo).toBeDefined();
    const other = realUpdateEnv({ serviceHome: "/root", scope: "system" });
    expect("authentik" in other).toBe(false);
    expect("blueprintIo" in other).toBe(false);
  });
  test("fills every field from the process and the configuration", () => {
    const env = realUpdateEnv({ serviceHome: "/home/svc", scope: "system" });
    expect(env.homes).toEqual(["/home/svc", "/root"]);
    expect(env.scope).toBe("system");
    expect(env.pathEnv).toBe(process.env.PATH ?? "");
    expect(env.execPath).toBe(process.execPath);
    expect(env.version).toBe(VERSION);
    expect([env.platform, env.arch]).toEqual([process.platform, process.arch]);
    for (const item of [
      "fetch",
      "run",
      "writeTemp",
      "removeTemp",
      "exists",
      "readFile",
      "realpath",
      "startWatchdog",
    ] as const)
      expect(typeof env[item]).toBe("function");
  });

  const cfg = { serviceHome: "/root", scope: "system" } as Config;
  const enoent = () => Object.assign(new Error("nope"), { code: "ENOENT" });

  test("registeredClients is empty when the registry file is missing", () => {
    const env = realUpdateEnv(cfg, {
      lstat: () => {
        throw enoent();
      },
      readFile: () => {
        throw enoent();
      },
    });
    expect(env.registeredClients?.()).toEqual([]);
  });

  test("registeredClients reads a trusted registry file", () => {
    const dirs = new Set(["/etc", "/etc/claude-rc-launcher"]);
    const env = realUpdateEnv(cfg, {
      lstat: (file) => ({ uid: 0, mode: dirs.has(file) ? 0o040755 : 0o100644 }),
      readFile: () => "client /opt/claude-rc\n",
    });
    expect(env.registeredClients?.()).toEqual(["/opt/claude-rc"]);
  });

  describe("registryStat", () => {
    test("ENOENT and ENOTDIR give undefined, other errors throw", () => {
      for (const code of ["ENOENT", "ENOTDIR"])
        expect(
          registryStat(() => {
            throw Object.assign(new Error(code), { code });
          })("/x"),
        ).toBeUndefined();
      expect(() =>
        registryStat(() => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        })("/x"),
      ).toThrow("denied");
    });
    test("the real lstat does not follow a symlink", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "rs-"));

      try {
        writeFileSync(path.join(dir, "f"), "x");
        symlinkSync(path.join(dir, "f"), path.join(dir, "l"));
        const st = registryStat((item) => lstatSync(item));
        expect(defined(st(path.join(dir, "l"))).mode & 0o170000).toBe(0o120000);
        expect(defined(st(path.join(dir, "f"))).mode & 0o170000).toBe(0o100000);
        expect(st(path.join(dir, "gone"))).toBeUndefined();
        expect(st(path.join(dir, "f", "sub"))).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("trustedClientCheck", () => {
    const fake = (item: Record<string, { uid: number; mode: number }>) => (entry: string) => {
      const value = item[entry] as { uid: number; mode: number } | undefined;
      if (!value) throw enoent();
      return value;
    };

    const good = { "/opt/c": { uid: 0, mode: 0o100755 }, "/opt": { uid: 0, mode: 0o040755 } };

    const check = (item: Record<string, { uid: number; mode: number }>) => {
      const lines: string[] = [];
      return { ok: trustedClientCheck(fake(item), (line) => lines.push(line)), lines };
    };

    test("a root-owned file in a root-owned directory is trusted", () => {
      expect(check(good).ok("/opt/c")).toBe(true);
    });
    test("a missing path is not trusted", () => {
      expect(check({}).ok("/opt/c")).toBe(false);
    });
    test("a symlink is not trusted", () => {
      expect(check({ ...good, "/opt/c": { uid: 0, mode: 0o120777 } }).ok("/opt/c")).toBe(false);
    });
    test("a file owned by someone else or writable by group or others is not trusted", () => {
      expect(check({ ...good, "/opt/c": { uid: 1000, mode: 0o100755 } }).ok("/opt/c")).toBe(false);
      expect(check({ ...good, "/opt/c": { uid: 0, mode: 0o100775 } }).ok("/opt/c")).toBe(false);
    });
    test("a file in a group-writable or non-root directory is not trusted, and the refusal is logged once", () => {
      const result = check({ ...good, "/opt": { uid: 0, mode: 0o040775 } });
      expect(result.ok("/opt/c")).toBe(false);
      expect(result.ok("/opt/c")).toBe(false);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).toContain("/opt/c");
      expect(check({ ...good, "/opt": { uid: 1000, mode: 0o040755 } }).ok("/opt/c")).toBe(false);
    });
  });

  test("run, writeTemp and removeTemp work on this machine", () => {
    const env = realUpdateEnv({ serviceHome: "/root", scope: "system" });
    expect(env.run(["sh", "-c", "echo hi; exit 3"])).toEqual({ code: 3, stdout: "hi\n", stderr: "" });
    expect(env.run(["/no/such/binary"]).code).not.toBe(0);
    const item = env.writeTemp("x", new Uint8Array([1, 2]));
    expect(Array.from(env.readFile(item))).toEqual([1, 2]);
    env.removeTemp(item);
    expect(env.exists(item)).toBe(false);
  });

  test("runAsync returns output, a spawn failure as 127, and kills a command that outlives its timeout", async () => {
    const env = realUpdateEnv({ serviceHome: "/home/svc", scope: "system" });
    expect(await env.runAsync?.(["echo", "claude-rc 1.2.3"])).toEqual({
      code: 0,
      stdout: "claude-rc 1.2.3\n",
      stderr: "",
    });
    expect((await env.runAsync?.(["/no/such/binary"]))?.code).toBe(127);
    const t0 = Date.now();
    const runResult = defined(await env.runAsync?.(["sleep", "5"], { timeoutMs: 200 }));
    expect(runResult.code).not.toBe(0);
    expect(Date.now() - t0).toBeLessThan(3_000);
  });

  test("runAsync returns after the timeout even when a grandchild keeps the pipes open", async () => {
    const env = realUpdateEnv({ serviceHome: "/home/svc", scope: "system" });
    const t0 = Date.now();
    const runResult = defined(await env.runAsync?.(["sh", "-c", "sleep 3 & echo hi; sleep 3"], { timeoutMs: 200 }));
    expect(runResult.code).not.toBe(0);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe("assertRootOnlyFolder", () => {
  const stats = (table: Record<string, { uid: number; mode: number }>) => (value: string) => defined(table[value]);
  const same = (value: string) => value;
  const good = { uid: 0, mode: 0o755 };

  test("passes when the folder and every folder above it belong to root and only root can write", () => {
    const lstat = stats({ "/": good, "/opt": good, "/opt/ak": good, "/opt/ak/claude-rc": good });
    expect(() => {
      assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).not.toThrow();
  });

  test("refuses a folder that group can write, and names it", () => {
    const lstat = stats({ "/": good, "/opt": good, "/opt/ak": good, "/opt/ak/claude-rc": { uid: 0, mode: 0o775 } });
    expect(() => {
      assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).toThrow("/opt/ak/claude-rc can be written by a user other than root (group can write)");
  });

  test("refuses a folder above it that another user owns, also with the sticky bit", () => {
    const lstat = stats({ "/": good, "/opt": { uid: 1000, mode: 0o755 }, "/opt/ak": good, "/opt/ak/claude-rc": good });
    expect(() => {
      assertRootOnlyFolder("/opt/ak/claude-rc", lstat, same);
    }).toThrow("/opt can be written by a user other than root (owner uid 1000)");
    const sticky = stats({ "/": { uid: 0, mode: 0o1777 }, "/tmp": { uid: 0, mode: 0o1777 } });
    expect(() => {
      assertRootOnlyFolder("/tmp", sticky, same);
    }).toThrow("/tmp can be written");
  });

  test("checks the real path, so a link into a writable folder fails", () => {
    const lstat = stats({ "/": good, "/home": { uid: 0, mode: 0o777 }, "/home/u": good });
    expect(() => {
      assertRootOnlyFolder("/link", lstat, () => "/home/u");
    }).toThrow("/home can be written");
  });
});
