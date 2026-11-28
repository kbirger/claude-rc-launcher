import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinInstances } from "../src/win/instances";
import { winRunner, winStopPid } from "../src/win/bgwin";
import type { WinDeps } from "../src/win/instances";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bgwin-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("winRunner", () => {
  test("winRunner returns the log file as stdout", async () => {
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const spawn: WinDeps["spawn"] = (cmd, args, o) => {
      calls.push({ cmd, args, cwd: o.cwd });
      appendFileSync(o.logFile, "hello\n");
      return { pid: 7, exited: Promise.resolve(0) };
    };
    const run = winRunner({ spawn, killTree: async () => {}, claudeBin: "claude.exe", logDir: join(dir, "bg") });
    const result = await run(["--bg", "x"], { cwd: "C:\\work", timeoutMs: 1000 });
    expect(result).toEqual({ code: 0, stdout: "hello\n", stderr: "" });
    expect(calls).toEqual([{ cmd: "claude.exe", args: ["--bg", "x"], cwd: "C:\\work" }]);
    expect(readdirSync(join(dir, "bg"))).toEqual([]);
  });

  test("winRunner kills the tree at the timeout", async () => {
    const killed: number[] = [];
    let release!: (code: number) => void;
    const spawn: WinDeps["spawn"] = (_c, _a, o) => {
      appendFileSync(o.logFile, "partial");
      return { pid: 9, exited: new Promise<number>((resolve) => (release = resolve)) };
    };
    const killTree = async (pid: number) => {
      killed.push(pid);
      release(1);
    };
    const run = winRunner({ spawn, killTree, claudeBin: "claude.exe", logDir: join(dir, "bg") });
    const result = await run([], { cwd: dir, timeoutMs: 20 });
    expect(killed).toEqual([9]);
    expect(result.timedOut).toBe(true);
    expect(result.stdout).toBe("partial");
    expect(existsSync(join(dir, "bg")) && readdirSync(join(dir, "bg")).length).toBe(0);
  });

  test("winRunner reports a spawn failure as code 127", async () => {
    const spawn: WinDeps["spawn"] = () => {
      throw new Error("nope");
    };
    const run = winRunner({ spawn, killTree: async () => {}, claudeBin: "x", logDir: join(dir, "bg") });
    expect((await run([], { cwd: dir, timeoutMs: 100 })).code).toBe(127);
  });
});

describe("winStopPid", () => {
  const proc = { pid: 5, procStart: "134403574778031049", kind: "bg", remoteControl: true } as const;
  const sleep = async () => {};

  test("winStopPid refuses a changed start time", async () => {
    const kills: number[] = [];
    const result = await winStopPid(proc, {
      fileTime: async () => "134403574778031050",
      kill: (pid) => kills.push(pid),
      stillLive: async () => true,
      sleep,
    });
    expect(result).toBe("changed");
    expect(kills).toEqual([]);
  });

  test("winStopPid stops a matching process", async () => {
    const kills: number[] = [];
    let live = true;
    const result = await winStopPid(proc, {
      fileTime: async () => "134403574778031049",
      kill: (pid) => {
        kills.push(pid);
        live = false;
      },
      stillLive: async () => live,
      sleep,
    });
    expect(result).toBe("stopped");
    expect(kills).toEqual([5]);
  });

  test("winStopPid reports stuck", async () => {
    const kills: number[] = [];
    let sleeps = 0;
    const result = await winStopPid(proc, {
      fileTime: async () => "134403574778031049",
      kill: (pid) => kills.push(pid),
      stillLive: async () => true,
      sleep: async () => {
        sleeps++;
      },
    });
    expect(result).toBe("stuck");
    expect(kills).toEqual([5]);
    expect(sleeps).toBe(20);
  });
});

describe("WinInstances.backgroundRunner", () => {
  function make(admin: boolean) {
    const used: string[] = [];
    const fake =
      (name: string): WinDeps["spawn"] =>
      (_c, _a, o) => {
        used.push(name);
        appendFileSync(o.logFile, name);
        return { pid: 1, exited: Promise.resolve(0) };
      };
    const instances = new WinInstances(
      {
        roots: [dir],
        serviceUser: "svc",
        serviceHome: dir,
        claudeBin: "claude.exe",
        claudeRcArgs: [],
        namePrefix: "",
        instanceDir: dir,
        serviceIsAdmin: admin,
      },
      { spawn: fake("plain"), spawnRestricted: fake("restricted"), killTree: async () => {} },
    );
    return { instances, used };
  }

  test("an admin service always uses the restricted spawn", async () => {
    const { instances, used } = make(true);
    const result = await instances.backgroundRunner()([], { cwd: dir, timeoutMs: 1000 });
    expect(used).toEqual(["restricted"]);
    expect(result.stdout).toBe("restricted");
  });

  test("a service that is not an admin uses the plain spawn", async () => {
    const { instances, used } = make(false);
    await instances.backgroundRunner()([], { cwd: dir, timeoutMs: 1000 });
    expect(used).toEqual(["plain"]);
  });
});
