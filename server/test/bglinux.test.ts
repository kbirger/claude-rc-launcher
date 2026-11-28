import { describe, expect, test } from "bun:test";
import { linuxStopPid, userRunner } from "../src/bglinux";
import type { LiveProcess } from "../src/livesessions";
import type { RunResult } from "../src/runner";

const proc: LiveProcess = { pid: 7, procStart: "42", kind: "bg", remoteControl: true };

function deps(over: { live?: (calls: number) => boolean; start?: string } = {}) {
  const signals: string[] = [];
  let checks = 0;
  let slept = 0;
  return {
    signals,
    slept: () => slept,
    deps: {
      startTime: async () => over.start ?? "42",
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
  test("linuxStopPid reports stuck", async () => {
    const d = deps({ live: () => true });
    expect(await linuxStopPid(proc, d.deps)).toBe("stuck");
    expect(d.signals).toEqual(["SIGTERM 7", "SIGKILL 7"]);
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
      cmd: "setpriv",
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
