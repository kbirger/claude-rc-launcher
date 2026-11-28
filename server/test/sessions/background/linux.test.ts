import { describe, expect, test } from "bun:test";
import {
  claudeProcessCheck,
  exePath,
  findKill,
  linuxStopPid,
  linuxStopper,
  userRunner,
  userSignal,
} from "../../../src/sessions/background/linux";
import type { ProcOwnerReads } from "../../../src/sessions/background/linux";
import { startBackground } from "../../../src/sessions/background/start";
import type { LiveProcess } from "../../../src/sessions/live";
import type { RunResult, Runner } from "../../../src/shared/runner";

const proc: LiveProcess = { pid: 7, procStart: "42", kind: "bg", remoteControl: true };

function deps(
  over: { live?: (calls: number) => boolean; start?: string | ((calls: number) => string); claude?: boolean } = {},
) {
  const signals: string[] = [];
  let checks = 0;
  let starts = 0;
  let slept = 0;
  return {
    signals,
    slept: () => slept,
    deps: {
      startTime: async () => {
        starts++;
        return typeof over.start === "function" ? over.start(starts) : (over.start ?? "42");
      },
      isClaude: async () => over.claude ?? true,
      signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => {
        signals.push(`${sig} ${pid}`);
      },
      stillLive: async () => over.live?.(++checks) ?? false,
      sleep: async (ms: number) => {
        slept += ms;
      },
    },
  };
}

describe("linuxStopPid", () => {
  test("linuxStopPid stops with SIGTERM", async () => {
    const d = deps({ live: (n) => n === 1 });
    expect(await linuxStopPid(proc, d.deps)).toBe("stopped");
    expect(d.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid falls back to SIGKILL", async () => {
    const d = deps({ live: (n) => n <= 40 });
    expect(await linuxStopPid(proc, d.deps)).toBe("stopped");
    expect(d.signals).toEqual(["SIGTERM 7", "SIGKILL 7"]);
    expect(d.slept()).toBeGreaterThanOrEqual(10_000);
  });
  test("linuxStopPid refuses a changed start time", async () => {
    const d = deps({ start: "43" });
    expect(await linuxStopPid(proc, d.deps)).toBe("changed");
    expect(d.signals).toEqual([]);
  });
  test("linuxStopPid refuses a process that is not Claude Code of the user", async () => {
    const d = deps({ claude: false });
    expect(await linuxStopPid(proc, d.deps)).toBe("changed");
    expect(d.signals).toEqual([]);
  });
  test("linuxStopPid checks the identity also without a start time", async () => {
    const d = deps({ claude: false });
    expect(await linuxStopPid({ ...proc, procStart: undefined }, d.deps)).toBe("changed");
    expect(d.signals).toEqual([]);
  });
  test("linuxStopPid refuses a process that changed before SIGKILL", async () => {
    const d = deps({ live: () => true, start: (n) => (n === 1 ? "42" : "43") });
    expect(await linuxStopPid(proc, d.deps)).toBe("changed");
    expect(d.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid checks the identity again before SIGKILL", async () => {
    let checks = 0;
    const d = deps({ live: () => true });
    const result = await linuxStopPid(proc, { ...d.deps, isClaude: async () => ++checks === 1 });
    expect(result).toBe("changed");
    expect(d.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid reports stuck", async () => {
    const d = deps({ live: () => true });
    expect(await linuxStopPid(proc, d.deps)).toBe("stuck");
    expect(d.signals).toEqual(["SIGTERM 7", "SIGKILL 7"]);
  });
});

describe("claudeProcessCheck", () => {
  const BIN = "/home/u/.local/bin/claude";
  const REAL = "/home/u/.local/share/claude/versions/2.1.5";
  const reads = (over: Partial<ProcOwnerReads> = {}): ProcOwnerReads => ({
    ownerOf: async () => 1000,
    exeOf: async () => "/home/u/.local/share/claude/versions/2.1.3",
    realpath: async (path) => (path === BIN ? REAL : undefined),
    ...over,
  });

  test("accepts Claude Code of the user, also an older version", async () => {
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: reads() })(7)).toBe(true);
    const current = reads({ exeOf: async () => REAL });
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: current })(7)).toBe(true);
  });
  test("refuses another uid", async () => {
    const other = reads({ ownerOf: async () => 0 });
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: other })(7)).toBe(false);
  });
  test("refuses a program outside the folder of the claude program", async () => {
    for (const exe of ["/usr/bin/bash", "/home/u/.local/share/claude/versions-evil/x", "/home/u/.local/share/claude"]) {
      const other = reads({ exeOf: async () => exe });
      expect([exe, await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: other })(7)]).toEqual([exe, false]);
    }
  });
  test("refuses when a read fails", async () => {
    for (const over of [
      { ownerOf: async () => undefined },
      { exeOf: async () => undefined },
      { realpath: async () => undefined },
    ] satisfies Partial<ProcOwnerReads>[]) {
      expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: reads(over) })(7)).toBe(false);
    }
  });
  test("without a uid only the program decides", async () => {
    const other = reads({ ownerOf: async () => 0 });
    expect(await claudeProcessCheck({ claudeBin: BIN, reads: other })(7)).toBe(true);
  });
  test("the exe link loses the deleted mark of an updated program", () => {
    expect(exePath("/home/u/.local/share/claude/versions/2.1.3 (deleted)")).toBe(
      "/home/u/.local/share/claude/versions/2.1.3",
    );
    expect(exePath("/usr/bin/bash")).toBe("/usr/bin/bash");
  });
  test.skipIf(process.platform !== "linux")(
    "the real reads refuse this process, which is not Claude Code",
    async () => {
      expect(await claudeProcessCheck({ uid: process.getuid?.(), claudeBin: "/nonexistent/claude" })(process.pid)).toBe(
        false,
      );
    },
  );
});

/** asUser runs setpriv from a fixed absolute path (findSetpriv), never from a PATH search. */
const SETPRIV = expect.stringMatching(/^\/.+\/setpriv$/) as unknown as string;

describe("userSignal", () => {
  test("a node that switches user runs kill as the user, from a fixed path", async () => {
    const seen: { cmd: string; args: string[]; env?: Record<string, string>; timeoutMs?: number }[] = [];

    const run: Runner = async (cmd, args, opts = {}) => {
      seen.push({ cmd, args, env: opts.env, timeoutMs: opts.timeoutMs });
      return { code: 0, stdout: "", stderr: "" };
    };

    const signal = userSignal(
      { home: "/home/u", path: "/usr/bin", uid: 1000, gid: 1001 },
      { kill: "/usr/bin/kill", run },
    );
    await signal?.(7, "SIGTERM");
    await signal?.(7, "SIGKILL");
    expect(seen.map((call) => [call.cmd, ...call.args])).toEqual([
      [SETPRIV, "--reuid", "1000", "--regid", "1001", "--init-groups", "--", "/usr/bin/kill", "-s", "TERM", "7"],
      [SETPRIV, "--reuid", "1000", "--regid", "1001", "--init-groups", "--", "/usr/bin/kill", "-s", "KILL", "7"],
    ]);
    expect(seen[0].env?.HOME).toBe("/home/u");
    expect(seen[0].timeoutMs).toBe(10_000);
  });
  test("a node that switches user and has no kill program cannot signal", () => {
    expect(
      userSignal({ home: "/home/u", path: "/usr/bin", uid: 1000, gid: 1001 }, { kill: undefined }),
    ).toBeUndefined();
  });
  test("a node without a user switch signals itself", () => {
    expect(userSignal({ home: "/home/u", path: "/usr/bin" }, { kill: undefined })).toBeFunction();
  });
  test("findKill takes the first fixed path that exists, never a PATH search", () => {
    expect(findKill((path) => path === "/bin/kill")).toBe("/bin/kill");
    expect(findKill(() => true)).toBe("/usr/bin/kill");
    expect(findKill(() => false)).toBeUndefined();
  });
});

describe("a forged live file", () => {
  // The file names a live pid with a matching start time, but the pid is not Claude Code of the instance user.
  const forged: LiveProcess = { pid: 1, procStart: "42", kind: "interactive", remoteControl: false };

  async function start(reads: ProcOwnerReads) {
    const sent: string[] = [];

    const run: Runner = async (cmd, args) => {
      sent.push([cmd, ...args].join(" "));
      return { code: 0, stdout: "", stderr: "" };
    };

    const stopPid = linuxStopper({
      identity: { home: "/home/u", path: "/usr/bin", uid: 1000, gid: 1000 },
      claudeBin: "/home/u/.local/bin/claude",
      run,
      reads,
      kill: "/usr/bin/kill",
      startTime: async () => "42",
      stillLive: async () => true,
      sleep: async () => {},
    });
    const result = await startBackground({
      sessionId: "14fc543e-92c1-4df4-bd9d-676d81368707",
      cwd: "/work",
      restart: true,
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      findProcess: async () => forged,
      stopPid,
      trust: async () => {},
      ownDaemonFails: true,
      lockKey: `forged-${Math.random()}`,
    });
    return { result, sent };
  }

  const claudeOf = (exe: string, owner: number): ProcOwnerReads => ({
    ownerOf: async () => owner,
    exeOf: async () => exe,
    realpath: async () => "/home/u/.local/share/claude/versions/2.1.5",
  });

  test("a process of another uid gives 409 and no signal", async () => {
    const { result, sent } = await start(claudeOf("/home/u/.local/share/claude/versions/2.1.5", 0));
    expect(result).toEqual({ ok: false, status: 409, error: "The session's process changed. Try again." });
    expect(sent).toEqual([]);
  });
  test("a process that is not Claude Code gives 409 and no signal", async () => {
    const { result, sent } = await start(claudeOf("/usr/sbin/sshd", 1000));
    expect(result).toEqual({ ok: false, status: 409, error: "The session's process changed. Try again." });
    expect(sent).toEqual([]);
  });
  test("Claude Code of the user gets the signal as the user", async () => {
    const { sent } = await start(claudeOf("/home/u/.local/share/claude/versions/2.1.5", 1000));
    // setpriv itself comes from a fixed absolute path (findSetpriv in asUser), never from a PATH search.
    expect(sent[0]).toMatch(/^\/\S+\/setpriv --reuid 1000 --regid 1000 --init-groups -- \/usr\/bin\/kill -s TERM 1$/);
  });
});

describe("userRunner", () => {
  test("userRunner runs as the user", async () => {
    const seen: { cmd: string; args: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number }[] = [];

    const run = async (
      cmd: string,
      args: string[],
      opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
    ) => {
      seen.push({ cmd, args, ...opts });
      return { code: 0, stdout: "ok", stderr: "" } satisfies RunResult;
    };

    const id = { home: "/home/u", path: "/usr/bin", uid: 1000, gid: 1001 };
    const result = await userRunner(
      id,
      "/home/u/.local/bin/claude",
      run,
    )(["agents", "--json"], {
      cwd: "/srv/p",
      timeoutMs: 5000,
    });
    expect(result.stdout).toBe("ok");
    expect(seen[0]).toMatchObject({
      cmd: SETPRIV,
      args: [
        "--reuid",
        "1000",
        "--regid",
        "1001",
        "--init-groups",
        "--",
        "/home/u/.local/bin/claude",
        "agents",
        "--json",
      ],
      cwd: "/srv/p",
      timeoutMs: 5000,
    });
    expect(seen[0].env?.HOME).toBe("/home/u");
  });
});
