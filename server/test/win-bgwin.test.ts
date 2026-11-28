import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WinInstances } from "../src/win/WinInstances";
import type { Runner } from "../src/shared/runner";
import { powershellProcess, winRunner, winStopPid } from "../src/win/bgwin";
import type { WinDeps } from "../src/win/WinInstances";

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

describe("powershellProcess", () => {
  const answer = (stdout: string, code = 0) => {
    const seen: { cmd: string; args: string[]; timeoutMs?: number }[] = [];

    const run: Runner = (cmd, args, opts = {}) => {
      seen.push({ cmd, args, timeoutMs: opts.timeoutMs });
      return Promise.resolve({ code, stdout, stderr: "" });
    };

    return { run, seen };
  };

  test("reads the start time, the program and the owner in one call", async () => {
    const { run, seen } = answer(
      `${JSON.stringify({ start: "134403574778031049", path: "C:\\Users\\svc\\.local\\bin\\claude.exe", owner: "HOST\\svc" })}\r\n`,
    );
    expect(await powershellProcess(run)(5)).toEqual({
      start: "134403574778031049",
      path: "C:\\Users\\svc\\.local\\bin\\claude.exe",
      owner: "HOST\\svc",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].cmd).toBe("powershell.exe");
    expect(seen[0].args.at(-1)).toContain("Get-Process -Id 5;");
    expect(seen[0].args.at(-1)).toContain("ProcessId=5");
    expect(seen[0].timeoutMs).toBe(10_000);
  });
  test("a start time that is a JSON number, bad JSON or a failed call gives undefined", async () => {
    for (const [stdout, code] of [
      ['{"start":134403574778031049,"path":"C:\\\\claude.exe","owner":"svc"}', 0],
      ["not json", 0],
      ['{"start":"1","path":"C:\\\\claude.exe","owner":"svc"}', 1],
      ['{"start":"1","owner":"svc"}', 0],
      ["[]", 0],
    ] as const) {
      expect(await powershellProcess(answer(stdout, code).run)(5)).toBeUndefined();
    }
  });
  test("a bad pid runs nothing", async () => {
    const { run, seen } = answer("");
    expect(await powershellProcess(run)(0)).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("winStopPid", () => {
  const proc = { pid: 5, procStart: "134403574778031049", kind: "bg", remoteControl: true } as const;

  const sleep = async () => {};

  const CLAUDE = { start: "134403574778031049", path: "C:\\Users\\svc\\.local\\bin\\claude.exe", owner: "HOST\\svc" };

  async function refused(info: Partial<typeof CLAUDE> | undefined, account: { owner?: string } = { owner: "svc" }) {
    const kills: number[] = [];
    const result = await winStopPid(proc, {
      query: async () => (info === undefined ? undefined : { ...CLAUDE, ...info }),
      owner: account.owner,
      kill: (pid) => kills.push(pid),
      stillLive: async () => true,
      sleep,
    });
    return { result, kills };
  }

  test("winStopPid refuses a changed start time", async () => {
    expect(await refused({ start: "134403574778031050" })).toEqual({ result: "changed", kills: [] });
  });

  test("winStopPid refuses a process that is not claude.exe", async () => {
    expect(await refused({ path: "C:\\Windows\\System32\\svchost.exe" })).toEqual({ result: "changed", kills: [] });
    expect(await refused({ path: "" })).toEqual({ result: "changed", kills: [] });
  });

  test("winStopPid refuses a process of another owner", async () => {
    expect(await refused({ owner: "HOST\\other" })).toEqual({ result: "changed", kills: [] });
    expect(await refused({ owner: "" })).toEqual({ result: "changed", kills: [] });
    expect(await refused({ owner: "OTHER\\svc" }, { owner: "HOST\\svc" })).toEqual({ result: "changed", kills: [] });
    expect(await refused({}, {})).toEqual({ result: "changed", kills: [] });
  });

  test("winStopPid refuses when the query fails", async () => {
    expect(await refused(undefined)).toEqual({ result: "changed", kills: [] });
  });

  test("winStopPid matches the owner with or without the machine prefix, in any case", async () => {
    for (const [owner, user] of [
      ["HOST\\svc", "svc"],
      ["host\\SVC", "HOST\\svc"],
      ["svc", "SVC"],
    ]) {
      const kills: number[] = [];
      let live = true;
      const result = await winStopPid(proc, {
        query: async () => ({ ...CLAUDE, owner, path: "C:\\x\\CLAUDE.EXE" }),
        owner: user,
        kill: (pid) => {
          kills.push(pid);
          live = false;
        },
        stillLive: async () => live,
        sleep,
      });
      expect([owner, user, result, kills]).toEqual([owner, user, "stopped", [5]]);
    }
  });

  test("winStopPid reports stuck", async () => {
    const kills: number[] = [];
    let sleeps = 0;
    const result = await winStopPid(proc, {
      query: async () => CLAUDE,
      owner: "svc",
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

  test("backgroundOwner names the service account", () => {
    expect(make(false).instances.backgroundOwner()).toBe("svc");
  });

  test("a service that is not an admin uses the plain spawn", async () => {
    const { instances, used } = make(false);
    await instances.backgroundRunner()([], { cwd: dir, timeoutMs: 1000 });
    expect(used).toEqual(["plain"]);
  });
});
