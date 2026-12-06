import { describe, expect, test } from "bun:test";
import type { Instances } from "../../src/instances/types";
import type { ProcessReader, ProcessRow, SessionRoot } from "../../src/sessions/processes";
import { ProcessWatches } from "../../src/sessions/ProcessWatches";
import type { ProcessesEvent } from "../../src/sessions/ProcessWatches";
import type { SessionCatalog } from "../../src/sessions/SessionCatalog";
import { SessionMemory } from "../../src/sessions/SessionMemory";
import { HttpError } from "../../src/shared/HttpError";
import { fakeTimers } from "../faketimers";

const MB = 1024 * 1024;
const INSTANCE = "0123456789ab";

/** Lets the promise chain of a sample run to its end. */
const flush = () => Bun.sleep(1);

function rig() {
  const state = {
    rows: [{ pid: 10, ppid: 1, name: "claude", bytes: 100 * MB }] as ProcessRow[],
    live: true,
    reads: 0,
    targets: undefined as boolean | undefined,
    roots: [] as SessionRoot[],
    read: undefined as (() => Promise<void>) | undefined,
    homeError: undefined as Error | undefined,
    /** False: the reader gives no entry for a root, as for a pid of another user. */
    entries: true,
  };
  const reader: ProcessReader = {
    read: async (roots, options) => {
      state.reads++;
      state.targets = options.targets;
      state.roots = roots;
      await state.read?.();
      if (!state.entries) return new Map<SessionRoot, ProcessRow[]>();
      return new Map<SessionRoot, ProcessRow[]>(roots.map((root) => [root, state.rows]));
    },
  };
  const catalog = {
    processes: () => Promise.resolve(state.live ? ["s1", "s2"].map((sessionId) => ({ sessionId, pid: 10 })) : []),
  } as unknown as SessionCatalog;
  const instances = {
    claudeHome: () =>
      state.homeError ? Promise.reject(state.homeError) : Promise.resolve({ home: "/h", identity: { uid: 4321 } }),
  } as unknown as Instances;
  const timers = fakeTimers();
  const events: ProcessesEvent[] = [];
  const watches = new ProcessWatches({
    instances,
    memory: new SessionMemory({ catalog, reader }),
    reader,
    emit: (event) => void events.push(event),
    timers,
    now: () => timers.now(),
  });

  const beat = async (session = "s1") => {
    const answer = watches.beat(INSTANCE, session);
    await flush();
    return answer;
  };

  const advance = async (ms: number) => {
    await timers.advance(ms);
    await flush();
  };

  return { state, timers, events, watches, beat, advance };
}

describe("ProcessWatches", () => {
  test("samples at once, with the labels, and emits only the fields of the payload", async () => {
    const { state, events, beat } = rig();
    expect(await beat()).toBe("ok");
    expect(state.targets).toBe(true);
    expect(events).toEqual([
      {
        type: "processes",
        instance: INSTANCE,
        session: "s1",
        scannedAt: new Date(0).toISOString(),
        state: "ok",
        processes: [{ pid: 10, ppid: 1, name: "claude", bytes: 100 * MB, total: 100 * MB }],
      },
    ]);
  });

  test("samples every 5 s, and emits for a move of 1 MB from the last event, not for less", async () => {
    const { state, events, beat, advance } = rig();
    await beat();
    state.rows = [{ ...state.rows[0], bytes: 100.6 * MB }];
    await advance(5000);
    expect(state.reads).toBe(2);
    expect(events.length).toBe(1);
    state.rows = [{ ...state.rows[0], bytes: 101 * MB }];
    await advance(5000);
    expect(events.length).toBe(2);
    expect(events[1].processes[0].bytes).toBe(101 * MB);
  });

  test("emits for a changed set of pids and for a changed label", async () => {
    const { state, events, beat, advance } = rig();
    await beat();
    state.rows = [...state.rows, { pid: 11, ppid: 10, name: "bun", bytes: 1 }];
    await advance(5000);
    expect(events.length).toBe(2);
    state.rows = [state.rows[0], { ...state.rows[1], target: "test" }];
    await advance(5000);
    expect(events.length).toBe(3);
    await advance(5000);
    expect(events.length).toBe(3);
  });

  test("emits for a total that moves 1 MB while no process does", async () => {
    const { state, events, beat, advance } = rig();
    const child = (pid: number, bytes: number) => ({ pid, ppid: 10, name: "bun", bytes });
    state.rows = [state.rows[0], child(11, 10 * MB), child(12, 10 * MB)];
    await beat();
    state.rows = [state.rows[0], child(11, 10.6 * MB), child(12, 10.6 * MB)];
    await advance(5000);
    expect(events.length).toBe(2);
  });

  test("reads the root with the user of the instance", async () => {
    const { state, beat } = rig();
    await beat();
    expect(state.roots).toEqual([{ pid: 10, uid: 4321 }]);
  });

  test("a beat after stop does nothing", async () => {
    const { state, timers, events, watches, beat } = rig();
    watches.stop();
    await beat();
    expect(state.reads).toBe(0);
    expect(events).toEqual([]);
    expect(timers.pending()).toBe(0);
  });

  test("ended with an empty list when the live file goes", async () => {
    const { state, events, beat, advance } = rig();
    await beat();
    state.live = false;
    await advance(5000);
    expect(events[1]).toMatchObject({ state: "ended", processes: [] });
  });

  test("a live file whose root the reader gives no rows for is an error, not ended", async () => {
    const { state, events, beat } = rig();
    state.entries = false;
    await beat();
    expect(events[0]).toMatchObject({ state: "error", processes: [] });
  });

  test("a missing instance is ended, another failure is an error", async () => {
    const gone = rig();
    gone.state.homeError = new HttpError(404, "instance not found");
    await gone.beat();
    expect(gone.events[0].state).toBe("ended");

    const broken = rig();
    broken.state.read = () => Promise.reject(new Error("no table"));
    await broken.beat();
    expect(broken.events[0]).toMatchObject({ state: "error", processes: [] });
  });

  test("a hung read is an error after 3 s, and no second read starts until it ends", async () => {
    const { state, events, beat, advance } = rig();

    let release = () => {};

    state.read = () => new Promise<void>((resolve) => (release = resolve));
    await beat();
    await advance(2999);
    expect(events).toEqual([]);
    await advance(1);
    expect(events.map((event) => event.state)).toEqual(["error"]);
    await beat();
    await advance(20_000);
    expect(state.reads).toBe(1);
    state.read = undefined;
    release();
    await flush();
    // The late result is dropped.
    expect(events.map((event) => event.state)).toEqual(["error", "error"]);
    await advance(5000);
    expect(state.reads).toBe(2);
    expect(events.at(-1)?.state).toBe("ok");
  });

  test("ends 60 s after the last beat and leaves no timer", async () => {
    const { state, timers, beat, advance } = rig();
    await beat();
    await advance(40_000);
    await beat();
    await advance(59_999);
    const reads = state.reads;
    await advance(1);
    expect(timers.pending()).toBe(0);
    await advance(60_000);
    expect(state.reads).toBe(reads);
  });

  test("a ninth watch is full, a known one is not, and an ended watch frees its place", async () => {
    const { beat, advance } = rig();
    for (let index = 0; index < 8; index++) expect(await beat(`other${String(index)}`)).toBe("ok");
    expect(await beat("s1")).toBe("full");
    expect(await beat("other0")).toBe("ok");
    await advance(60_000);
    expect(await beat("s1")).toBe("ok");
  });

  test("a beat on a watch sends the latest sample again, also one that was not emitted", async () => {
    const { state, events, beat, advance } = rig();
    await beat();
    state.rows = [{ ...state.rows[0], bytes: 100.5 * MB }];
    await advance(5000);
    await beat();
    expect(state.reads).toBe(2);
    expect(events.length).toBe(2);
    expect(events[1].processes[0].bytes).toBe(100.5 * MB);
  });

  test("a watch made again during a hung read starts no second read until that one ends", async () => {
    const { state, events, beat, advance } = rig();

    let release = () => {};

    state.read = () => new Promise<void>((resolve) => (release = resolve));
    await beat();
    await advance(60_000);
    await beat();
    await advance(3000);
    expect(state.reads).toBe(1);
    expect(events.map((event) => event.state)).toEqual(["error", "error"]);
    state.read = undefined;
    release();
    await flush();
    expect(state.reads).toBe(2);
    // The result of this read came after the limit of its sample, so the next sample is the first to count.
    await advance(5000);
    expect(events.at(-1)?.state).toBe("ok");
  });

  test("stop ends all watches, and a read that lands later emits nothing", async () => {
    const { state, timers, events, watches, beat } = rig();

    let release = () => {};

    state.read = () => new Promise<void>((resolve) => (release = resolve));
    await beat();
    watches.stop();
    release();
    await flush();
    expect(events).toEqual([]);
    expect(timers.pending()).toBe(0);
  });
});
