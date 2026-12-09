import { describe, expect, test } from "bun:test";
import { setprivWrap } from "../../../src/platform/linux/asuser";
import {
  claudeProcessCheck,
  exePath,
  findKill,
  linuxStopPid,
  linuxStopper,
  userRunner,
  userSignal,
} from "../../../src/platform/linux/background";
import type { ProcOwnerReads } from "../../../src/platform/linux/background";
import { startBackground } from "../../../src/sessions/background/start";
import type { LiveProcess } from "../../../src/sessions/live";
import type { RunResult, Runner } from "../../../src/shared/runner";
import { noCommands } from "../../fakemachine";
import { defined } from "../../support";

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
      startTime: () => {
        starts++;
        return Promise.resolve(typeof over.start === "function" ? over.start(starts) : (over.start ?? "42"));
      },
      isClaude: () => Promise.resolve(over.claude ?? true),
      signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => {
        signals.push(`${sig} ${pid}`);
      },
      stillLive: () => Promise.resolve(over.live?.(++checks) ?? false),
      sleep: (ms: number) => {
        slept += ms;
        return Promise.resolve();
      },
    },
  };
}

describe("linuxStopPid", () => {
  test("linuxStopPid stops with SIGTERM", async () => {
    const stop = deps({ live: (count) => count === 1 });
    expect(await linuxStopPid(proc, stop.deps)).toBe("stopped");
    expect(stop.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid falls back to SIGKILL", async () => {
    const stop = deps({ live: (count) => count <= 40 });
    expect(await linuxStopPid(proc, stop.deps)).toBe("stopped");
    expect(stop.signals).toEqual(["SIGTERM 7", "SIGKILL 7"]);
    expect(stop.slept()).toBeGreaterThanOrEqual(10_000);
  });
  test("linuxStopPid refuses a changed start time", async () => {
    const stop = deps({ start: "43" });
    expect(await linuxStopPid(proc, stop.deps)).toBe("changed");
    expect(stop.signals).toEqual([]);
  });
  test("linuxStopPid refuses a process that is not Claude Code of the user", async () => {
    const stop = deps({ claude: false });
    expect(await linuxStopPid(proc, stop.deps)).toBe("changed");
    expect(stop.signals).toEqual([]);
  });
  test("linuxStopPid checks the identity also without a start time", async () => {
    const stop = deps({ claude: false });
    expect(await linuxStopPid({ ...proc, procStart: undefined }, stop.deps)).toBe("changed");
    expect(stop.signals).toEqual([]);
  });
  test("linuxStopPid refuses a process that changed before SIGKILL", async () => {
    const stop = deps({ live: () => true, start: (count) => (count === 1 ? "42" : "43") });
    expect(await linuxStopPid(proc, stop.deps)).toBe("changed");
    expect(stop.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid checks the identity again before SIGKILL", async () => {
    let checks = 0;
    const stop = deps({ live: () => true });
    const result = await linuxStopPid(proc, { ...stop.deps, isClaude: () => Promise.resolve(++checks === 1) });
    expect(result).toBe("changed");
    expect(stop.signals).toEqual(["SIGTERM 7"]);
  });
  test("linuxStopPid reports stuck", async () => {
    const stop = deps({ live: () => true });
    expect(await linuxStopPid(proc, stop.deps)).toBe("stuck");
    expect(stop.signals).toEqual(["SIGTERM 7", "SIGKILL 7"]);
  });
});

describe("claudeProcessCheck", () => {
  const BIN = "/home/u/.local/bin/claude";
  const REAL = "/home/u/.local/share/claude/versions/2.1.5";
  const reads = (over: Partial<ProcOwnerReads> = {}): ProcOwnerReads => ({
    ownerOf: () => Promise.resolve(1000),
    exeOf: () => Promise.resolve("/home/u/.local/share/claude/versions/2.1.3"),
    realpath: (path) => Promise.resolve(path === BIN ? REAL : undefined),
    ...over,
  });

  test("accepts Claude Code of the user, also an older version", async () => {
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: reads() })(7)).toBe(true);
    const current = reads({ exeOf: () => Promise.resolve(REAL) });
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: current })(7)).toBe(true);
  });
  test("refuses another uid", async () => {
    const other = reads({ ownerOf: () => Promise.resolve(0) });
    expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: other })(7)).toBe(false);
  });
  test("refuses a program outside the folder of the claude program", async () => {
    for (const exe of ["/usr/bin/bash", "/home/u/.local/share/claude/versions-evil/x", "/home/u/.local/share/claude"]) {
      const other = reads({ exeOf: () => Promise.resolve(exe) });
      expect([exe, await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: other })(7)]).toEqual([exe, false]);
    }
  });
  test("refuses when a read fails", async () => {
    for (const over of [
      { ownerOf: () => Promise.resolve(undefined) },
      { exeOf: () => Promise.resolve(undefined) },
      { realpath: () => Promise.resolve(undefined) },
    ] satisfies Partial<ProcOwnerReads>[]) {
      expect(await claudeProcessCheck({ uid: 1000, claudeBin: BIN, reads: reads(over) })(7)).toBe(false);
    }
  });
  test("without a uid only the program decides", async () => {
    const other = reads({ ownerOf: () => Promise.resolve(0) });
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

/** The setpriv switch (setprivWrap) runs setpriv from a fixed absolute path, never from a PATH search. */
const SETPRIV = expect.stringMatching(/^\/.+\/setpriv$/) as unknown as string;

describe("userSignal", () => {
  test("a node that switches user runs kill as the user, from a fixed path", async () => {
    const seen: { cmd: string; args: string[]; env?: Record<string, string>; timeoutMs?: number }[] = [];

    const run: Runner = (cmd, args, opts = {}) => {
      seen.push({ cmd, args, env: opts.env, timeoutMs: opts.timeoutMs });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };

    const signal = userSignal(
      {
        home: "/home/u",
        path: "/usr/bin",
        uid: 1000,
        gid: 1001,
        wrap: setprivWrap(1000, 1001, () => "/usr/bin/setpriv"),
      },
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
      userSignal({ home: "/home/u", path: "/usr/bin", uid: 1000, gid: 1001 }, { kill: undefined, run: noCommands }),
    ).toBeUndefined();
  });
  test("an identity with only a uid or only a gid is refused and signals nothing", async () => {
    const seen: string[] = [];

    const run: Runner = (cmd) => {
      seen.push(cmd);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };

    for (const half of [{ uid: 1000 }, { gid: 1001 }]) {
      const wrap = setprivWrap(1000, 1001, () => "/usr/bin/setpriv");
      const signal = defined(
        userSignal({ home: "/home/u", path: "/usr/bin", ...half, wrap }, { kill: "/usr/bin/kill", run }),
      );
      const error = await signal(999_999_999, "SIGTERM").then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("the node has no user switch");
    }

    expect(seen).toEqual([]);
  });
  test("a node without a user switch signals itself", () => {
    expect(userSignal({ home: "/home/u", path: "/usr/bin" }, { kill: undefined, run: noCommands })).toBeFunction();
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

    const run: Runner = (cmd, args) => {
      sent.push([cmd, ...args].join(" "));
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };

    const stopPid = linuxStopper({
      identity: {
        home: "/home/u",
        path: "/usr/bin",
        uid: 1000,
        gid: 1000,
        wrap: setprivWrap(1000, 1000, () => "/usr/bin/setpriv"),
      },
      claudeBin: "/home/u/.local/bin/claude",
      run,
      reads,
      kill: "/usr/bin/kill",
      startTime: () => Promise.resolve("42"),
      stillLive: () => Promise.resolve(true),
      sleep: async () => {},
    });
    const result = await startBackground({
      sessionId: "14fc543e-92c1-4df4-bd9d-676d81368707",
      cwd: "/work",
      restart: true,
      run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
      findProcess: () => Promise.resolve(forged),
      stopPid,
      trust: async () => {},
      ownDaemonFails: true,
      lockKey: `forged-${Math.random()}`,
    });
    return { result, sent };
  }

  const claudeOf = (exe: string, owner: number): ProcOwnerReads => ({
    ownerOf: () => Promise.resolve(owner),
    exeOf: () => Promise.resolve(exe),
    realpath: () => Promise.resolve("/home/u/.local/share/claude/versions/2.1.5"),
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
    // setpriv itself comes from a fixed absolute path (setprivWrap), never from a PATH search.
    expect(sent[0]).toMatch(/^\/\S+\/setpriv --reuid 1000 --regid 1000 --init-groups -- \/usr\/bin\/kill -s TERM 1$/);
  });
});

describe("userRunner", () => {
  test("userRunner runs as the user", async () => {
    const seen: { cmd: string; args: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number }[] = [];

    const run = (
      cmd: string,
      args: string[],
      opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
    ) => {
      seen.push({ cmd, args, ...opts });
      return Promise.resolve({ code: 0, stdout: "ok", stderr: "" } satisfies RunResult);
    };

    const id = {
      home: "/home/u",
      path: "/usr/bin",
      uid: 1000,
      gid: 1001,
      wrap: setprivWrap(1000, 1001, () => "/usr/bin/setpriv"),
    };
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
