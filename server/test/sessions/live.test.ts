import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSessionProcess, findSessionSocket, readLiveSessions, statStartTime } from "../../src/sessions/live";
import type { LiveFs, ProcReads } from "../../src/sessions/live";
import { HostPlatform } from "../../src/shared/HostPlatform";
import { asyncItems, defined } from "../support";

const HOME = "/h";
const DIR = join(HOME, ".claude", "sessions");
const S1 = "11111111-1111-1111-1111-111111111111";
const S2 = "22222222-2222-2222-2222-222222222222";
const MACHINE = "9b8897d1776243e09c1d9e28b59898cc";

const file = (pid: number, extra: object = {}) =>
  JSON.stringify({
    pid,
    sessionId: S1,
    cwd: "/work",
    kind: "interactive",
    entrypoint: "sdk-cli",
    status: "busy",
    statusUpdatedAt: 1,
    name: "proj-1",
    nameSource: "derived",
    updatedAt: 1,
    ...extra,
  });

/** A sessions folder in memory. `asked` records every path the reader opened, `listed` counts the names it took. */
function fakeFs(files: Record<string, string>, asked: string[] = [], listed = { count: 0 }): LiveFs {
  return {
    entries: (dir) => {
      if (dir !== DIR) {
        const failure = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }) };
      }

      function* names() {
        for (const name of Object.keys(files)) {
          listed.count++;
          yield name;
        }
      }

      return asyncItems(names());
    },
    readHead: (path, max) => {
      asked.push(path);
      const name = path.slice(DIR.length + 1);
      const text = files[name] as string | undefined;
      if (text === undefined) return Promise.reject(new Error("ENOENT"));
      return Promise.resolve(Buffer.from(text).subarray(0, max));
    },
    realpath: (path) => Promise.resolve(path),
  };
}

/** No /proc: liveness falls back to `alive`. */
const NO_PROC: ProcReads = {
  startTime: () => Promise.resolve(undefined),
  machineId: () => Promise.resolve(undefined),
  pidNamespace: () => Promise.resolve(undefined),
  firstSession: () => Promise.resolve(undefined),
};
const alive = (pids: number[]) => (pid: number) => pids.includes(pid);
const live = (
  files: Record<string, string>,
  pids: number[],
  extra: Partial<Parameters<typeof readLiveSessions>[0]> = {},
) => readLiveSessions({ home: HOME, fs: fakeFs(files), alive: alive(pids), proc: NO_PROC, ...extra });

describe("readLiveSessions", () => {
  test("a file of a running process gives its status, Remote Control state and name", async () => {
    const files = {
      "100.json": file(100, { bridgeSessionId: "cse_abc" }),
      "200.json": file(200, { sessionId: S2, status: "idle", name: "other" }),
    };
    const item = await live(files, [100, 200]);
    expect([...item.entries()]).toEqual([
      [
        S1,
        {
          status: "busy",
          remoteControl: true,
          name: "proj-1",
          nameIsDefault: true,
          bridgeId: "cse_abc",
          entrypoint: "sdk-cli",
        },
      ],
      [S2, { status: "idle", remoteControl: false, name: "other", nameIsDefault: true, entrypoint: "sdk-cli" }],
    ]);
  });

  test("a file whose process is dead is ignored", async () => {
    expect((await live({ "100.json": file(100) }, [])).size).toBe(0);
  });

  test("key files are never opened, and nothing but .json files is", async () => {
    const asked: string[] = [];
    const files = { "100.json": file(100), "100.abc123.key": "peerToken", "notes.txt": "x", "100.json.key": "t" };
    const liveSessions = await readLiveSessions({
      home: HOME,
      fs: fakeFs(files, asked),
      alive: alive([100]),
      proc: NO_PROC,
    });
    expect(liveSessions.size).toBe(1);
    expect(asked).toEqual([join(DIR, "100.json")]);
  });

  test("a file over 64 KB and a file that is not valid JSON are skipped", async () => {
    const big = file(100, { pad: "x".repeat(70 * 1024) });
    const files = {
      "100.json": big,
      "200.json": "{not json",
      "300.json": "[1,2]",
      "400.json": file(400, { sessionId: S2 }),
    };
    expect([...(await live(files, [100, 200, 300, 400])).keys()]).toEqual([S2]);
  });

  test("only the whitelisted fields are returned", async () => {
    const item = await live(
      { "100.json": file(100, { peerToken: "SECRET", messagingSocketPath: "/tmp/sock", bridgeSessionId: "cse_1" }) },
      [100],
    );
    const liveInfo = defined(item.get(S1));
    expect(Object.keys(liveInfo).sort()).toEqual([
      "bridgeId",
      "entrypoint",
      "name",
      "nameIsDefault",
      "remoteControl",
      "status",
    ]);
    expect(JSON.stringify(liveInfo)).not.toContain("SECRET");
    expect(JSON.stringify(liveInfo)).not.toContain("sock");
    expect(liveInfo.bridgeId).toBe("cse_1");
  });

  test("the entrypoint reaches LiveInfo only when it is a short string", async () => {
    const at = async (entrypoint: unknown) =>
      (await live({ "100.json": file(100, { entrypoint }) }, [100])).get(S1)?.entrypoint;
    expect(await at("cli")).toBe("cli");
    expect(await at(undefined)).toBeUndefined();
    expect(await at("")).toBeUndefined();
    expect(await at(5)).toBeUndefined();
    expect(await at("x".repeat(65))).toBeUndefined();
  });

  test("nameIsDefault is true only for nameSource derived", async () => {
    const cases: [string, object, boolean][] = [
      ["derived", {}, true],
      ["missing", { nameSource: undefined }, false],
      ["unknown", { nameSource: "future" }, false],
      ["user", { nameSource: "user" }, false],
    ];

    for (const [label, extra, want] of cases) {
      const liveInfo = defined((await live({ "100.json": file(100, extra) }, [100])).get(S1));
      expect([label, liveInfo.nameIsDefault === true]).toEqual([label, want]);
    }

    expect(
      JSON.stringify((await live({ "100.json": file(100, { nameSource: "user" }) }, [100])).get(S1)),
    ).not.toContain("nameSource");
  });

  test("the first session of the process is returned only when it differs from the one in the file", async () => {
    const proc = (first: string | undefined): ProcReads => ({ ...NO_PROC, firstSession: () => Promise.resolve(first) });
    const files = { "100.json": file(100) };
    const run = (first: string | undefined) =>
      readLiveSessions({ home: HOME, fs: fakeFs(files), alive: alive([100]), proc: proc(first) });
    expect((await run(S2)).get(S1)?.firstSessionId).toBe(S2);
    expect((await run(S1)).get(S1)?.firstSessionId).toBeUndefined();
    expect((await run(undefined)).get(S1)?.firstSessionId).toBeUndefined();
  });

  test("a bad pid, a pid that does not match the file name, or a bad session id is ignored", async () => {
    const checked: number[] = [];
    const files = {
      "0.json": file(0),
      "-1.json": file(-1),
      "100.json": file(101),
      "102.json": file(102, { sessionId: "../x" }),
      "104.json": file(104, { pid: "104" }),
    };
    const liveSessions = await readLiveSessions({
      home: HOME,
      fs: fakeFs(files),
      alive: (item) => (checked.push(item), true),
      proc: NO_PROC,
    });
    expect(liveSessions.size).toBe(0);
    expect(checked).not.toContain(0);
    expect(checked).not.toContain(-1);
  });

  test("a status other than busy or idle keeps the session live, with no status", async () => {
    const files = {
      "100.json": file(100, { status: "waiting" }),
      "101.json": file(101, { status: "x".repeat(5000), sessionId: S2 }),
    };
    const item = await live(files, [100, 101]);
    expect([...item.entries()]).toEqual([
      [S1, { remoteControl: false, name: "proj-1", nameIsDefault: true, entrypoint: "sdk-cli" }],
      [S2, { remoteControl: false, name: "proj-1", nameIsDefault: true, entrypoint: "sdk-cli" }],
    ]);
    expect("status" in defined(item.get(S1))).toBe(false);
  });

  test("a name that is not a string is left out", async () => {
    expect((await live({ "100.json": file(100, { name: 7 }) }, [100])).get(S1)).toEqual({
      status: "busy",
      remoteControl: false,
      entrypoint: "sdk-cli",
    });
  });

  test("a missing sessions folder gives an empty map", async () => {
    const liveSessions = await readLiveSessions({ home: "/nowhere", fs: fakeFs({}), alive: alive([]), proc: NO_PROC });
    expect(liveSessions.size).toBe(0);
  });

  test("at most 500 .json files are opened, and the listing stops there", async () => {
    const asked: string[] = [];
    const listed = { count: 0 };
    const files: Record<string, string> = {};
    for (let index = 1; index <= 10000; index++) files[`${index}.json`] = file(index);
    await readLiveSessions({ home: HOME, fs: fakeFs(files, asked, listed), alive: alive([]), proc: NO_PROC });
    expect(asked.length).toBe(500);
    expect(listed.count).toBeLessThan(10000);
  });

  test("a folder of 10,000 other names is not fully listed", async () => {
    const listed = { count: 0 };
    const files: Record<string, string> = {};
    for (let index = 1; index <= 10000; index++) files[`${index}.x.key`] = "t";
    files["1.json"] = file(1);
    const asked: string[] = [];
    await readLiveSessions({ home: HOME, fs: fakeFs(files, asked, listed), alive: alive([1]), proc: NO_PROC });
    expect(listed.count).toBe(5000);
    expect(asked).toEqual([]);
  });

  test("readLiveSessions marks a background session", async () => {
    const liveInfo = defined((await live({ "100.json": file(100, { kind: "bg" }) }, [100])).get(S1));
    expect(liveInfo.background).toBe(true);
  });

  test("readLiveSessions leaves other kinds unmarked", async () => {
    const liveSessions = await live(
      { "100.json": file(100, { kind: "interactive" }), "200.json": file(200, { kind: "other", sessionId: S2 }) },
      [100, 200],
    );
    expect("background" in defined(liveSessions.get(S1))).toBe(false);
    expect("background" in defined(liveSessions.get(S2))).toBe(false);
  });
});

describe("pid reuse", () => {
  const proc = (item: Partial<ProcReads> = {}): ProcReads => ({ ...NO_PROC, ...item });
  const domain = (machine = MACHINE, ns = "4026532689") => `linux:${machine}:pid:[${ns}]`;

  test("a process whose start time matches procStart is live, without kill", async () => {
    const item = await live({ "100.json": file(100, { procStart: "273029972" }) }, [], {
      proc: proc({ startTime: () => Promise.resolve("273029972") }),
    });
    expect(item.size).toBe(1);
  });

  test("a process whose start time differs from procStart is a reused pid and not live", async () => {
    const item = await live({ "100.json": file(100, { procStart: "273029972" }) }, [100], {
      proc: proc({ startTime: () => Promise.resolve("999") }),
    });
    expect(item.size).toBe(0);
  });

  test("a pid that /proc does not have is not live, without kill", async () => {
    const item = await live({ "100.json": file(100, { procStart: "1" }) }, [100], {
      proc: proc({ startTime: () => Promise.resolve("gone") }),
    });
    expect(item.size).toBe(0);
  });

  test.skipIf(process.platform !== "linux")("a host with procfs compares the start time", async () => {
    const item = { [`${process.pid}.json`]: file(process.pid, { procStart: "1" }) };
    const withProc = await live(item, [process.pid], { host: HostPlatform.of("linux"), proc: undefined });
    expect(withProc.size).toBe(0);
  });

  test("a host without procfs lets kill(pid, 0) decide", async () => {
    const item = { [`${process.pid}.json`]: file(process.pid, { procStart: "1" }) };
    const without = await live(item, [process.pid], {
      host: HostPlatform.of("linux").with({ procfs: false }),
      proc: undefined,
    });
    expect(without.size).toBe(1);
  });

  test("when /proc cannot be read, kill(pid, 0) decides", async () => {
    const item = { "100.json": file(100, { procStart: "1" }) };
    expect((await live(item, [100])).size).toBe(1);
    expect((await live(item, [])).size).toBe(0);
  });

  test("a pidDomain of another machine or another pid namespace is not live", async () => {
    const here = proc({
      startTime: () => Promise.resolve("1"),
      machineId: () => Promise.resolve(MACHINE),
      pidNamespace: () => Promise.resolve("4026532689"),
    });
    expect(
      (await live({ "100.json": file(100, { procStart: "1", pidDomain: domain() }) }, [], { proc: here })).size,
    ).toBe(1);
    expect(
      (
        await live({ "100.json": file(100, { procStart: "1", pidDomain: domain("0".repeat(32)) }) }, [100], {
          proc: here,
        })
      ).size,
    ).toBe(0);
    expect(
      (
        await live({ "100.json": file(100, { procStart: "1", pidDomain: domain(MACHINE, "1") }) }, [100], {
          proc: here,
        })
      ).size,
    ).toBe(0);
  });

  test("an unreadable machine id or namespace does not skip on that basis", async () => {
    const blind = proc({ startTime: () => Promise.resolve("1") });
    expect(
      (
        await live({ "100.json": file(100, { procStart: "1", pidDomain: domain("0".repeat(32), "1") }) }, [], {
          proc: blind,
        })
      ).size,
    ).toBe(1);
  });
});

test("statStartTime takes field 22, counted after the last closing parenthesis", () => {
  const rest = "S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 273029972 20 21";
  expect(statStartTime(`1234 (claude) ${rest}`)).toBe("273029972");
  expect(statStartTime(`1234 (a) b (c)) ${rest}`)).toBe("273029972");
  expect(statStartTime("garbage")).toBeUndefined();
});

describe("the real file system", () => {
  async function withHome(fn: (home: string, outside: string) => Promise<void>) {
    const base = await realpath(await mkdtemp(join(tmpdir(), "live-")));

    try {
      const home = join(base, "home");
      const outside = join(base, "outside");
      await mkdir(home);
      await mkdir(outside);
      await writeFile(join(outside, `${process.pid}.json`), file(process.pid));
      await fn(home, outside);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  test("the sessions folder under home is read and this process counts as alive", async () => {
    await withHome(async (home) => {
      const dir = join(home, ".claude", "sessions");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${process.pid}.json`), file(process.pid));
      // A pid far above any real pid limit: the file is dead.
      await writeFile(join(dir, "999999999.json"), file(999999999, { sessionId: S2 }));
      await writeFile(join(dir, `${process.pid}.x.key`), "peerToken");
      expect([...(await readLiveSessions({ home })).keys()]).toEqual([S1]);
    });
  });

  test("a sessions folder that is a link out of home gives no live sessions", async () => {
    await withHome(async (home, outside) => {
      await mkdir(join(home, ".claude"));
      await symlink(outside, join(home, ".claude", "sessions"));
      expect((await readLiveSessions({ home })).size).toBe(0);
    });
  });

  test("a .claude folder that is a link out of home gives no live sessions", async () => {
    await withHome(async (home, outside) => {
      await mkdir(join(outside, "sessions"));
      await writeFile(join(outside, "sessions", `${process.pid}.json`), file(process.pid));
      await symlink(outside, join(home, ".claude"));
      expect((await readLiveSessions({ home })).size).toBe(0);
    });
  });
});

describe("findSessionSocket", () => {
  const SOCK = "/run/user/0/claude/100.sock";
  const find = (files: Record<string, string>, pids: number[], id = S1, asked: string[] = []) =>
    findSessionSocket({ home: HOME, sessionId: id, fs: fakeFs(files, asked), alive: alive(pids), proc: NO_PROC });

  test("findSessionSocket returns the socket of the live session", async () => {
    expect(await find({ "100.json": file(100, { messagingSocketPath: SOCK }) }, [100])).toBe(SOCK);
  });

  test("findSessionSocket takes the newest file of the session", async () => {
    const files = {
      "100.json": file(100, { messagingSocketPath: "/a.sock", updatedAt: 1 }),
      "200.json": file(200, { messagingSocketPath: "/b.sock", updatedAt: 5 }),
    };
    expect(await find(files, [100, 200])).toBe("/b.sock");
  });

  test("findSessionSocket gives undefined for a dead pid", async () => {
    expect(await find({ "100.json": file(100, { messagingSocketPath: SOCK }) }, [])).toBeUndefined();
  });

  test("findSessionSocket gives undefined for a session id with no file", async () => {
    expect(await find({ "100.json": file(100, { messagingSocketPath: SOCK }) }, [100], S2)).toBeUndefined();
  });

  test("findSessionSocket gives undefined when there is no messagingSocketPath", async () => {
    expect(await find({ "100.json": file(100) }, [100])).toBeUndefined();
  });

  test("findSessionSocket ignores a socket path that is relative, over 1024 characters, holds a NUL, or is not a string", async () => {
    for (const bad of ["rel/x.sock", "/" + "a".repeat(1024), "/a\0b.sock", 42, null, ["/a.sock"]]) {
      expect(await find({ "100.json": file(100, { messagingSocketPath: bad }) }, [100])).toBeUndefined();
    }
  });

  test("findSessionSocket never opens a .key file", async () => {
    const asked: string[] = [];
    await find({ "100.json": file(100, { messagingSocketPath: SOCK }), "100.abc.key": "peerToken" }, [100], S1, asked);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some((item) => item.endsWith(".key"))).toBe(false);
  });
});

describe("readLiveSessions and the socket path", () => {
  test("readLiveSessions output has no socket path", async () => {
    const item = await live({ "100.json": file(100, { messagingSocketPath: "/run/secret-place.sock" }) }, [100]);
    expect(item.size).toBe(1);
    expect(JSON.stringify([...item.entries()])).not.toContain("secret-place");
  });
});

describe("findSessionProcess", () => {
  const ticks = (start: string | undefined): ProcReads => ({ ...NO_PROC, startTime: () => Promise.resolve(start) });
  const find = (files: Record<string, string>, proc: ProcReads, pids: number[] = [123]) =>
    findSessionProcess({ home: HOME, sessionId: S1, fs: fakeFs(files), alive: alive(pids), proc });

  test("findSessionProcess gives pid, kind and procStart", async () => {
    const files = { "123.json": file(123, { kind: "bg", procStart: "42", status: "idle" }) };
    expect(await find(files, ticks("42"))).toEqual({
      pid: 123,
      procStart: "42",
      kind: "bg",
      entrypoint: "sdk-cli",
      status: "idle",
      remoteControl: false,
    });
  });

  test("findSessionProcess gives the entrypoint only when it is a short string", async () => {
    const at = async (entrypoint: unknown) =>
      (await find({ "123.json": file(123, { procStart: "42", entrypoint }) }, ticks("42")))?.entrypoint;
    expect(await at("cli")).toBe("cli");
    expect(await at(7)).toBeUndefined();
    expect(await at("")).toBeUndefined();
    expect(await at("x".repeat(65))).toBeUndefined();
  });

  test("findSessionProcess maps an unknown kind to other", async () => {
    const files = { "123.json": file(123, { kind: "sdk", procStart: "42" }) };
    expect((await find(files, ticks("42")))?.kind).toBe("other");
  });

  test("findSessionProcess skips a reused pid", async () => {
    const files = { "123.json": file(123, { kind: "bg", procStart: "42" }) };
    expect(await find(files, ticks("43"))).toBeUndefined();
  });

  test("findSessionProcess keeps a Windows FILETIME", async () => {
    const files = {
      "123.json": file(123, { procStart: "134403574778031049", pidDomain: "win32:HOST" }),
    };
    expect((await find(files, NO_PROC))?.procStart).toBe("134403574778031049");
  });
});
