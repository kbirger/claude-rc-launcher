import { describe, expect, test } from "bun:test";
import { createClientVersions, oneUpdater } from "../../src/updates/updater";
import type { ClientLookup, ClientVersionIo } from "../../src/updates/updater";
import { rejection } from "../support";

/** A ClientVersionIo fake that also carries the fixed list of client paths. */
type Fake = ClientVersionIo & { clients: ClientLookup };

describe("createClientVersions", () => {
  const create = (io: Fake, options: { now?: () => number } = {}) =>
    createClientVersions(io, { clients: io.clients, ...options });

  const make = (answers: Record<string, string | null>) => {
    const calls: string[][] = [];
    const env: Fake = {
      clients: () => Object.keys(answers),
      run: (args: string[]) => {
        calls.push(args);
        const answer = answers[args[0]] as string | null | undefined;
        return answer === null || answer === undefined
          ? { code: 1, stdout: "", stderr: "boom" }
          : { code: 0, stdout: answer, stderr: "" };
      },
    };
    return { env, calls };
  };

  const item = "/usr/local/bin/claude-rc";
  const entry = "/root/.local/bin/claude-rc";

  test("one copy gives its version", async () => {
    expect(await create(make({ [item]: "claude-rc 0.8.2\n" }).env)()).toEqual([{ path: item, version: "0.8.2" }]);
  });
  test("a copy that exits 1 has no version", async () => {
    expect(await create(make({ [item]: null }).env)()).toEqual([{ path: item }]);
  });
  test("two copies give two entries", async () => {
    expect(await create(make({ [item]: "claude-rc 0.8.2\n", [entry]: "claude-rc 0.8.0\n" }).env)()).toEqual([
      { path: item, version: "0.8.2" },
      { path: entry, version: "0.8.0" },
    ]);
  });
  test("no copy gives an empty list", async () => {
    expect(await create(make({}).env)()).toEqual([]);
  });
  test("a second call within the ttl runs no command, and one after it does", async () => {
    const { env, calls } = make({ [item]: "claude-rc 0.8.2\n" });
    let value = 1_000;
    const get = create(env, { now: () => value });
    await get();
    expect(calls.length).toBe(1);
    value += 59_000;
    await get();
    expect(calls.length).toBe(1);
    value += 2_000;
    await get();
    expect(calls.length).toBe(2);
  });
  test("runAsync is used when present, with a short timeout, and concurrent callers share one lookup", async () => {
    const seen: { args: string[]; timeoutMs?: number }[] = [];
    let release!: (event: { code: number; stdout: string; stderr: string }) => void;
    const env: Fake = {
      clients: () => [item],
      run: () => {
        throw new Error("sync run must not be used");
      },
      runAsync: (args: string[], opts?: { timeoutMs?: number }) => {
        seen.push({ args, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
        return new Promise((res) => (release = res));
      },
    };
    const get = create(env);
    const p1 = get();
    const p2 = get();
    await Bun.sleep(0);
    release({ code: 0, stdout: "claude-rc 1.0.0\n", stderr: "" });
    expect(await p1).toEqual([{ path: item, version: "1.0.0" }]);
    expect(await p2).toEqual([{ path: item, version: "1.0.0" }]);
    expect(seen).toEqual([{ args: [item, "--version"], timeoutMs: 2_000 }]);
  });
  test("reset makes the next call ask again", async () => {
    const { env, calls } = make({ [item]: "claude-rc 0.8.2\n" });
    const get = create(env, { now: () => 1_000 });
    await get();
    get.reset();
    await get();
    expect(calls.length).toBe(2);
  });
  test("a lookup in flight during reset does not store its old answer", async () => {
    let answer = "claude-rc 0.8.2\n";
    let release!: (event: { code: number; stdout: string; stderr: string }) => void;
    let calls = 0;
    const env: Fake = {
      clients: () => [item],
      run: () => ({ code: 0, stdout: answer, stderr: "" }),
      runAsync: () => {
        calls++;
        return calls === 1
          ? new Promise((res) => (release = res))
          : Promise.resolve({ code: 0, stdout: answer, stderr: "" });
      },
    };
    const get = create(env, { now: () => 1_000 });
    const old = get();
    await Bun.sleep(0);
    get.reset();
    answer = "claude-rc 0.8.3\n";
    release({ code: 0, stdout: "claude-rc 0.8.2\n", stderr: "" });
    expect(await old).toEqual([{ path: item, version: "0.8.2" }]);
    expect(await get()).toEqual([{ path: item, version: "0.8.3" }]);
    expect(calls).toBe(2);
  });
  test("a lookup that throws rejects once and does not stick", async () => {
    let count = 0;
    const env: Fake = {
      clients: () => {
        if (count++ === 0) throw new Error("fs broke");
        return [item];
      },
      run: () => ({ code: 0, stdout: "claude-rc 1.0.0\n", stderr: "" }),
    };
    const get = create(env);
    expect((await rejection(get())).message).toContain("fs broke");
    expect(await get()).toEqual([{ path: item, version: "1.0.0" }]);
  });
});

describe("oneUpdater", () => {
  test("it builds with the hooks of the first call", () => {
    const hooks = { onLog: () => {} };
    const built: unknown[] = [];
    const updater = { run: () => Promise.resolve({ status: "up-to-date" as const, from: "1.0.0", clients: [] }) };
    const guarded = oneUpdater((given) => {
      built.push(given);
      return updater;
    });

    expect(guarded(hooks)).toBe(updater);
    expect(built).toEqual([hooks]);
  });

  test("a second call throws and does not build again", () => {
    let builds = 0;
    const guarded = oneUpdater(() => {
      builds++;
      return { run: () => Promise.resolve({ status: "up-to-date" as const, from: "1.0.0", clients: [] }) };
    });
    guarded({});

    expect(() => guarded({})).toThrow("the updater of this process exists already");
    expect(builds).toBe(1);
  });

  test("a build that throws on its first call lets a second call build again", () => {
    const updater = { run: () => Promise.resolve({ status: "up-to-date" as const, from: "1.0.0", clients: [] }) };
    let builds = 0;
    const guarded = oneUpdater(() => {
      builds++;
      if (builds === 1) throw new Error("build failed");
      return updater;
    });

    expect(() => guarded({})).toThrow("build failed");
    expect(guarded({})).toBe(updater);
    expect(builds).toBe(2);
  });
});
