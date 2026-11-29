import { describe, expect, test } from "bun:test";
import { withSessionLock } from "../../../src/sessions/background/lock";
import { stopSession } from "../../../src/sessions/background/stop";
import type { StopSessionDeps } from "../../../src/sessions/background/stop";
import type { LiveProcess } from "../../../src/sessions/live";

const V5 = "2c82c1e2-c87f-5ad0-8721-058760173de5";
const V4 = "14fc543e-92c1-4df4-bd9d-676d81368707";

const proc = (over: Partial<LiveProcess> = {}): LiveProcess =>
  ({ pid: 4242, kind: "bg", procStart: "100", ...over }) as LiveProcess;
/** A child of a Remote Control server: kind interactive, entrypoint sdk-cli and a Remote Control connection. */
const serverChild = (over: Partial<LiveProcess> = {}): LiveProcess =>
  proc({ kind: "interactive", entrypoint: "sdk-cli", remoteControl: true, ...over });

const setup = (opts: {
  sessionId?: string;
  lives?: (LiveProcess | undefined)[];
  stopped?: "stopped" | "changed" | "stuck";
  code?: number;
}) => {
  const calls: string[] = [];
  const lives = [...(opts.lives ?? [])];
  let last: LiveProcess | undefined;

  const deps: StopSessionDeps = {
    sessionId: opts.sessionId ?? V4,
    cwd: "/work",
    lockKey: `k-${Math.random()}`,
    run: (args) => {
      calls.push(args.join(" "));
      return Promise.resolve({ code: opts.code ?? 0, stdout: "", stderr: "" });
    },
    findProcess: () => {
      if (lives.length > 0) last = lives.shift();
      return Promise.resolve(last);
    },
    stopPid: () => {
      calls.push("stopPid");
      return Promise.resolve(opts.stopped ?? "stopped");
    },
    sleep: () => Promise.resolve(),
  };

  return { deps, calls };
};

describe("stopSession", () => {
  test("a background session is stopped with claude stop", async () => {
    const { deps, calls } = setup({ lives: [proc(), undefined] });
    expect(await stopSession(deps)).toEqual({ ok: true });
    expect(calls).toEqual(["stop 14fc543e"]);
  });

  test("a server session is stopped with the checked stop", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild()] });
    expect(await stopSession(deps)).toEqual({ ok: true });
    expect(calls).toEqual(["stopPid"]);
  });

  test("a server session with a changed process is refused", async () => {
    const { deps } = setup({ sessionId: V5, lives: [serverChild()], stopped: "changed" });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "The session's process changed. Try again.",
    });
  });

  test("a server session without procStart is refused", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild({ procStart: undefined })] });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "The session's process changed. Try again.",
    });
    expect(calls).toEqual([]);
  });

  test("a terminal session is refused", async () => {
    const { deps, calls } = setup({ lives: [proc({ kind: "interactive" })] });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "This session cannot be stopped from here.",
    });
    expect(calls).toEqual([]);
  });

  test("a v5 id with a terminal entrypoint is refused", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild({ entrypoint: "cli" })] });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "This session cannot be stopped from here.",
    });
    expect(calls).toEqual([]);
  });

  test("a v5 id without an entrypoint is refused", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild({ entrypoint: undefined })] });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "This session cannot be stopped from here.",
    });
    expect(calls).toEqual([]);
  });

  test("a v5 id with sdk-cli and Remote Control is stopped", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild()] });
    expect(await stopSession(deps)).toEqual({ ok: true });
    expect(calls).toEqual(["stopPid"]);
  });

  test("a v5 id without Remote Control is refused", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild({ remoteControl: false })] });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "This session cannot be stopped from here.",
    });
    expect(calls).toEqual([]);
  });

  test("stopPid gives stuck gives 500", async () => {
    const { deps, calls } = setup({ sessionId: V5, lives: [serverChild()], stopped: "stuck" });
    expect(await stopSession(deps)).toEqual({ ok: false, status: 500, error: "The session did not stop." });
    expect(calls).toEqual(["stopPid"]);
  });

  test("a session that is not live is refused", async () => {
    const { deps } = setup({ lives: [undefined] });
    expect(await stopSession(deps)).toEqual({ ok: false, status: 409, error: "This session is not running." });
  });

  test("a failing claude stop gives 502", async () => {
    const { deps } = setup({ lives: [proc()], code: 1 });
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 502,
      error: "Claude Code could not stop the background session.",
    });
  });

  test("a background session that stays live gives 500", async () => {
    const { deps } = setup({ lives: [proc()] });
    expect(await stopSession(deps)).toEqual({ ok: false, status: 500, error: "The session did not stop." });
  });

  test("a stop while a start runs gets 409", async () => {
    const { deps, calls } = setup({ lives: [proc(), undefined] });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const start = withSessionLock(deps.lockKey, "busy", async () => (await gate, "done"));
    expect(await stopSession(deps)).toEqual({
      ok: false,
      status: 409,
      error: "Another action for this session is already running.",
    });
    expect(calls).toEqual([]);
    release();
    expect(await start).toBe("done");
  });
});
