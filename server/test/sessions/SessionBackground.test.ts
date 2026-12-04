import { describe, expect, test } from "bun:test";
import type { Instances } from "../../src/instances";
import type { BackgroundPieces, BackgroundPlatform } from "../../src/sessions/background/types";
import type { PinnedRoot } from "../../src/sessions/PinnedRoot";
import { SessionBackground } from "../../src/sessions/SessionBackground";
import type { ClaudeHome } from "../../src/sessions/SessionBackground";
import { HttpError } from "../../src/shared/HttpError";
import { PathError } from "../../src/shared/paths";
import { bunRunner } from "../../src/shared/runner";
import { rejection } from "../support";

const SID = "11111111-2222-3333-4444-555555555555";
const target: ClaudeHome = { path: "/work", home: "/home/u", claudeBin: "/bin/claude" };

function pieces(): BackgroundPieces {
  return {
    run: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    stopPid: () => Promise.resolve("stopped"),
    ownDaemonFails: false,
  };
}

/** A pinned root that records what start and stop got. */
function pinnedRoot() {
  const calls: { method: string; options: Record<string, unknown> }[] = [];
  const pinned = {
    session: { id: SID },
    background: (options: Record<string, unknown>) => (
      calls.push({ method: "background", options }),
      Promise.resolve({ ok: true, short: "11111111" })
    ),
    stop: (options: Record<string, unknown>) => (
      calls.push({ method: "stop", options }),
      Promise.resolve({ ok: true })
    ),
  } as unknown as PinnedRoot;
  return { pinned, calls };
}

const instances = { trustInstanceFolder: () => Promise.resolve() } as unknown as Instances;

function make(extra: Partial<ConstructorParameters<typeof SessionBackground>[0]> = {}, lines: string[] = []) {
  const platform: BackgroundPlatform = { pieces: () => pieces() };
  return new SessionBackground({ instances, platform, run: bunRunner, log: (line) => lines.push(line), ...extra });
}

const status = async (promise: Promise<unknown>) => {
  const error = await rejection(promise);
  return error instanceof HttpError ? [error.status, error.message] : error;
};

describe("SessionBackground.start", () => {
  test("it gives the pieces, the restart flag and a trust step for the real root to the pinned root", async () => {
    const { pinned, calls } = pinnedRoot();
    const out = await make().start({ target, pinned, instanceId: "0123456789ab", restart: true });
    expect(out).toEqual({ ok: true, short: "11111111" });
    expect(calls).toHaveLength(1);
    const options = calls[0].options;
    expect(options.restart).toBe(true);
    expect(typeof options.run).toBe("function");
    expect(typeof options.findProcess).toBe("function");
    expect(typeof options.stopPid).toBe("function");
    expect(options.lockKey).toBe(`/home/u\u0000${SID}`);
    expect(options.ownDaemonFails).toBe(false);
  });

  test("it is 501 without a claude program, without the trust method, and without a platform", async () => {
    const { pinned, calls } = pinnedRoot();
    const message = [501, "Background sessions are not available on this host."];
    const noBin = { ...target, claudeBin: undefined };
    expect(
      await status(
        Promise.resolve().then(() => make().start({ target: noBin, pinned, instanceId: "x", restart: false })),
      ),
    ).toEqual(message);
    const noTrust = make({ instances: {} as unknown as Instances });
    expect(
      await status(Promise.resolve().then(() => noTrust.start({ target, pinned, instanceId: "x", restart: false }))),
    ).toEqual(message);
    const noPlatform = make({ platform: undefined });
    expect(
      await status(Promise.resolve().then(() => noPlatform.start({ target, pinned, instanceId: "x", restart: false }))),
    ).toEqual(message);
    expect(calls).toEqual([]);
  });

  test("the platform gets the home, the claude program, the user and the identity of the instance", async () => {
    const seen: unknown[] = [];
    const platform: BackgroundPlatform = { pieces: (given) => (seen.push(given), pieces()) };
    const { pinned } = pinnedRoot();
    const identity = { home: "/home/u", path: "/bin", uid: 5, gid: 6 };
    await make({ platform }).start({
      target: { ...target, user: "u", identity },
      pinned,
      instanceId: "x",
      restart: false,
    });
    await make({ platform }).start({ target, pinned, instanceId: "x", restart: false });
    expect(seen).toEqual([
      { home: "/home/u", claudeBin: "/bin/claude", user: "u", identity },
      { home: "/home/u", claudeBin: "/bin/claude" },
    ]);
  });
});

describe("SessionBackground.stop", () => {
  test("it gives run, findProcess, stopPid and the lock key to the pinned root", async () => {
    const { pinned, calls } = pinnedRoot();
    expect(await make().stop({ target, pinned })).toEqual({ ok: true });
    expect(Object.keys(calls[0].options).sort()).toEqual(["findProcess", "lockKey", "run", "stopPid"]);
    expect(calls[0].options.lockKey).toBe(`/home/u\u0000${SID}`);
  });

  test("it is 501 without a claude program or a platform", async () => {
    const { pinned } = pinnedRoot();
    const message = [501, "Background sessions are not available on this host."];
    const noBin = { ...target, claudeBin: undefined };
    expect(await status(Promise.resolve().then(() => make().stop({ target: noBin, pinned })))).toEqual(message);
    expect(await status(Promise.resolve().then(() => make({ platform: undefined }).stop({ target, pinned })))).toEqual(
      message,
    );
  });
});

describe("SessionBackground.logged", () => {
  test("a result that worked is logged with status 200, and a refusal with its status", async () => {
    const lines: string[] = [];
    const background = make({}, lines);
    await background.logged("background", SID, () => Promise.resolve({ ok: true as const }));
    await background.logged("stop", SID, () => Promise.resolve({ ok: false as const, status: 409 }));
    expect(lines).toEqual([`background session=${SID} status=200`, `stop session=${SID} status=409`]);
  });

  test("a thrown HttpError or PathError is logged with its status, anything else with 500, and the error is thrown again", async () => {
    const lines: string[] = [];
    const background = make({}, lines);
    const boom = new Error("boom");
    expect(
      await rejection(background.logged("stop", SID, () => Promise.reject(new HttpError(404, "x")))),
    ).toBeInstanceOf(HttpError);
    expect(
      await rejection(background.logged("stop", SID, () => Promise.reject(new PathError(403, "x")))),
    ).toBeInstanceOf(PathError);
    expect(await rejection(background.logged("stop", SID, () => Promise.reject(boom)))).toBe(boom);
    expect(lines).toEqual([
      `stop session=${SID} status=404`,
      `stop session=${SID} status=403`,
      `stop session=${SID} status=500`,
    ]);
  });

  test("a bad session id is logged as a dash", async () => {
    const lines: string[] = [];
    await make({}, lines).logged("background", "../x", () => Promise.resolve({ ok: true as const }));
    expect(lines).toEqual(["background session=- status=200"]);
  });

  test("the work runs once and its result is returned as it is", async () => {
    let runs = 0;
    const result = await make().logged(
      "background",
      SID,
      () => (runs++, Promise.resolve({ ok: true as const, short: "abc" })),
    );
    expect(result).toEqual({ ok: true, short: "abc" });
    expect(runs).toBe(1);
  });
});
