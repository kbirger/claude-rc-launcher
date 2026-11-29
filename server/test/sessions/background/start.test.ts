import { describe, expect, test } from "bun:test";
import {
  hasJob,
  isServerSessionId,
  parseBackgrounded,
  resumeArgs,
  shortId,
  startBackground,
} from "../../../src/sessions/background/start";
import type { BackgroundDeps } from "../../../src/sessions/background/start";
import type { LiveProcess } from "../../../src/sessions/live";

const V5 = "2c82c1e2-c87f-5ad0-8721-058760173de5";
const V4 = "14fc543e-92c1-4df4-bd9d-676d81368707";

describe("start helpers", () => {
  test("isServerSessionId tells v5 from v4", () => {
    expect(isServerSessionId(V5)).toBe(true);
    expect(isServerSessionId(V4)).toBe(false);
  });

  test("shortId and resumeArgs", () => {
    expect(shortId(V4)).toBe("14fc543e");
    expect(resumeArgs(V4)).toEqual(["--bg", "--remote-control", "--resume", V4]);
  });

  test("parseBackgrounded accepts the short id", () => {
    expect(parseBackgrounded("backgrounded · 14fc543e (idle — send a prompt to start)\n", V4, false)).toEqual({
      ok: true,
    });
  });

  test("parseBackgrounded refuses a copy", () => {
    const out = "started a copy as 8405a449\nbackgrounded · 8405a449\n";
    expect(parseBackgrounded(out, V4, false)).toEqual({
      ok: false,
      error: "Claude Code started a copy of the session instead of the session itself.",
    });
  });

  test("parseBackgrounded refuses its own daemon on Linux", () => {
    const out = "Starting background service…\nbackgrounded · 14fc543e";
    expect(parseBackgrounded(out, V4, true)).toEqual({
      ok: false,
      error: "The session started outside the daemon unit. A node restart stops it.",
    });
    expect(parseBackgrounded(out, V4, false)).toEqual({ ok: true });
  });

  test("parseBackgrounded refuses other output", () => {
    expect(parseBackgrounded("", V4, false)).toEqual({
      ok: false,
      error: "Claude Code did not start the session in the background.",
    });
  });

  test("hasJob finds the session", () => {
    const json = '[{"id":"14fc543e","sessionId":"14fc543e-92c1-4df4-bd9d-676d81368707","kind":"background"}]';
    expect(hasJob(json, V4)).toBe(true);
    expect(hasJob(json, V5)).toBe(false);
    expect(hasJob("not json", V4)).toBe(false);
  });
});

describe("startBackground", () => {
  const OK_OUT = "backgrounded · 14fc543e (idle)\n";

  const setup = (over: Partial<BackgroundDeps> = {}, opts: { job?: boolean; live?: LiveProcess } = {}) => {
    const calls: string[] = [];

    const run: BackgroundDeps["run"] = (args) => {
      calls.push(args.join(" "));

      if (args[0] === "agents") {
        return Promise.resolve({ code: 0, stdout: JSON.stringify(opts.job ? [{ sessionId: V4 }] : []), stderr: "" });
      }

      if (args[0] === "--bg") return Promise.resolve({ code: 0, stdout: OK_OUT, stderr: "" });
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };

    let live = opts.live;
    const deps: BackgroundDeps = {
      sessionId: V4,
      cwd: "/work",
      restart: false,
      run,
      findProcess: () => Promise.resolve(live),
      stopPid: () => {
        calls.push("stopPid");
        live = undefined;
        return Promise.resolve("stopped" as const);
      },
      trust: () => {
        calls.push("trust");
        return Promise.resolve();
      },
      ownDaemonFails: false,
      lockKey: `k-${Math.random()}`,
      sleep: async () => {},
      ...over,
    };
    return { deps, calls };
  };

  const resume = "--bg --remote-control --resume " + V4;
  const term: LiveProcess = { pid: 5, procStart: "1", kind: "interactive", remoteControl: false };

  test("an inactive session starts at once", async () => {
    const { deps, calls } = setup();
    expect(await startBackground(deps)).toEqual({ ok: true, short: "14fc543e" });
    expect(calls[0]).toBe("trust");
    expect(calls.at(-1)).toBe(resume);
  });

  test("a server session is refused", async () => {
    const { deps, calls } = setup({ sessionId: V5 });
    const result = await startBackground(deps);
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(calls).toEqual([]);
  });

  test("a live session needs the restart flag", async () => {
    const { deps, calls } = setup({}, { live: term });
    expect(await startBackground(deps)).toEqual({
      ok: false,
      status: 409,
      error: "This session is running. Allow the restart to stop it first.",
    });
    expect(calls).not.toContain("stopPid");
  });

  test("a live terminal session is stopped, then resumed", async () => {
    const { deps, calls } = setup({ restart: true }, { live: term });
    expect((await startBackground(deps)).ok).toBe(true);
    expect(calls.indexOf("stopPid")).toBeLessThan(calls.indexOf(resume));
  });

  test("a changed process is refused", async () => {
    const { deps, calls } = setup({ restart: true, stopPid: () => Promise.resolve("changed") }, { live: term });
    expect(await startBackground(deps)).toEqual({
      ok: false,
      status: 409,
      error: "The session's process changed. Try again.",
    });
    expect(calls).not.toContain(resume);
  });

  test("a live process without procStart is refused", async () => {
    const { deps, calls } = setup({ restart: true }, { live: { pid: 5, kind: "interactive", remoteControl: false } });
    expect(await startBackground(deps)).toEqual({
      ok: false,
      status: 409,
      error: "The session's process changed. Try again.",
    });
    expect(calls).not.toContain("stopPid");
    expect(calls).not.toContain(resume);
  });

  test("a live background session is stopped with claude stop", async () => {
    const bg: LiveProcess = { pid: 6, procStart: "1", kind: "bg", remoteControl: false };
    const { deps, calls } = setup({ restart: true }, { live: bg });
    let polls = 0;
    deps.findProcess = () => Promise.resolve(polls++ < 2 ? bg : undefined);
    expect((await startBackground(deps)).ok).toBe(true);
    expect(calls).toContain("stop 14fc543e");
    expect(calls).not.toContain("stopPid");
  });

  test("a background session that stays live gives 500", async () => {
    const bg: LiveProcess = { pid: 6, procStart: "1", kind: "bg", remoteControl: false };
    const { deps } = setup({ restart: true }, { live: bg });
    expect(await startBackground(deps)).toEqual({ ok: false, status: 500, error: "The session did not stop." });
  });

  test("an old job is removed before the resume", async () => {
    const { deps, calls } = setup({}, { job: true });
    expect((await startBackground(deps)).ok).toBe(true);
    expect(calls.indexOf("rm 14fc543e")).toBeGreaterThan(-1);
    expect(calls.indexOf("rm 14fc543e")).toBeLessThan(calls.indexOf(resume));
  });

  test("a failed agents call gives 502 and no resume", async () => {
    for (const failure of [
      { code: 1, stdout: "", stderr: "" },
      { code: 124, stdout: "", stderr: "", timedOut: true },
    ]) {
      const { deps, calls } = setup({ lockKey: "agents" }, { job: true });
      const run = deps.run;
      deps.run = async (args, options) => (args[0] === "agents" ? (calls.push("agents"), failure) : run(args, options));
      expect(await startBackground(deps)).toEqual({
        ok: false,
        status: 502,
        error: "Claude Code could not list the background jobs.",
      });
      expect(calls).not.toContain("rm 14fc543e");
      expect(calls).not.toContain(resume);
    }

    // The lock is free again after each call.
    const { deps } = setup({ lockKey: "agents" });
    expect((await startBackground(deps)).ok).toBe(true);
  });

  test("the daemon step runs before the resume", async () => {
    const { deps, calls } = setup({}, { job: true });

    deps.ensureDaemon = () => {
      calls.push("daemon");
      return Promise.resolve({ ok: true as const });
    };

    await startBackground(deps);
    expect(calls.indexOf("daemon")).toBeGreaterThan(calls.indexOf("rm 14fc543e"));
    expect(calls.indexOf("daemon")).toBeLessThan(calls.indexOf(resume));
  });

  test("a daemon failure stops the start", async () => {
    const { deps, calls } = setup({
      ensureDaemon: () => Promise.resolve({ ok: false, status: 502, error: "no daemon" }),
    });
    expect(await startBackground(deps)).toEqual({ ok: false, status: 502, error: "no daemon" });
    expect(calls).not.toContain(resume);
  });

  test("a second start for the same session gets 409", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { deps } = setup({ lockKey: "same" });
    const slow: BackgroundDeps = {
      ...deps,
      run: async (args) => {
        if (args[0] === "agents") await gate;
        return deps.run(args, { cwd: "/work", timeoutMs: 1 });
      },
    };
    const first = startBackground(slow);
    const second = await startBackground({ ...deps, lockKey: "same" });
    expect(second).toEqual({ ok: false, status: 409, error: "Another action for this session is already running." });
    release();
    expect((await first).ok).toBe(true);
  });
});
