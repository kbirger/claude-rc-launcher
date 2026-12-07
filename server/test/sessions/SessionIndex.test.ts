import { Subject } from "rxjs";
import { describe, expect, test } from "bun:test";
import type { WatchBeat } from "../../src/hosts/nodeTopics";
import type { Instances } from "../../src/instances/types";
import type { SessionCatalog, SessionSummary } from "../../src/sessions/SessionCatalog";
import { capSessions, MAX_SESSIONS_BYTES } from "../../src/sessions/SessionIndex";
import type { SessionRow, SessionsEvent, SessionIndex, SessionIndexOptions } from "../../src/sessions/SessionIndex";
import { SessionMemory } from "../../src/sessions/SessionMemory";
import { WATCH_WINDOW_MS } from "../../src/shared/pollTriggers";
import type { Trigger } from "../../src/shared/pollTriggers";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { newNodeBus, onNodeEvent } from "../nodebus";
import { defined, rejection } from "../support";
import { testSessionIndex } from "../wiring";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sess = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  root: "/r",
  startedAt: iso(T0),
  lastActiveAt: iso(T0),
  remoteControl: false,
  ...over,
});
const inst = (id: string) => ({ id, path: `/srv/${id}`, name: `n-${id}`, state: "active", startedAt: null });

interface Parts {
  instances: ReturnType<typeof inst>[];
  failList: boolean;
  failHome: Set<string>;
  live: Map<string, Map<string, { status: string; remoteControl: boolean }>>;
  rows: Map<string, SessionSummary[]>;
  gate?: Promise<void>;
  /** The memory totals, by `instance\u0000session`. */
  totals: Map<string, number> | undefined;
}
interface Rig {
  index: SessionIndex;
  scans: () => number;
  totalReads: () => number;
  reads: () => string[];
  set: (change: Partial<Parts>) => void;
  timers: ReturnType<typeof fakeTimers>;
  /** The clock of the poll and of the watch window. A poll timer is pending while the index polls. */
  poll: ReturnType<typeof fakeTimers>;
  /** The heartbeats of a watcher. */
  beats: Subject<WatchBeat>;
  events: SessionsEvent[];
}

function rig(
  initial: Partial<Parts> = {},
  options: { noHome?: boolean; maxSessionsBytes?: number; memory?: SessionIndexOptions["memory"] } = {},
): Rig {
  const parts: Parts = {
    instances: [inst("a")],
    failList: false,
    failHome: new Set(),
    live: new Map(),
    rows: new Map(),
    totals: new Map(),
    ...initial,
  };
  let scans = 0;
  let totalReads = 0;
  const reads: string[] = [];
  const timers = fakeTimers(T0);
  const instances = {
    list: async () => {
      scans++;
      if (parts.gate) await parts.gate;
      if (parts.failList) throw new Error("list failed");
      return parts.instances;
    },
    ...(options.noHome
      ? {}
      : {
          claudeHome: (id: string) => {
            if (parts.failHome.has(id)) return Promise.reject(new Error("no home"));
            return Promise.resolve({ path: `/srv/${id}`, home: `/home/${id}` });
          },
        }),
  } as unknown as Instances;

  const catalog = {
    instance: (entry: { home: string }) => ({
      list: () => {
        reads.push(entry.home);
        return Promise.resolve(parts.rows.get(entry.home) ?? [sess(`s-${entry.home.slice(6)}`)]);
      },
    }),
    readLive: (home: string) => Promise.resolve(parts.live.get(home) ?? new Map()),
  } as unknown as SessionCatalog;

  const poll = fakeTimers(T0);
  const beats = new Subject<WatchBeat>();
  const bus = newNodeBus();
  const index = testSessionIndex({
    sink: bus,
    instances,
    catalog,
    beats,
    scheduler: new TimersScheduler(poll, () => poll.now()),
    timers,
    now: () => timers.now(),
    log: () => {},
    memory: options.memory ?? { totals: () => (totalReads++, Promise.resolve(parts.totals)) },
    ...(options.maxSessionsBytes ? { maxSessionsBytes: options.maxSessionsBytes } : {}),
  });
  const events: SessionsEvent[] = [];
  onNodeEvent(bus, (event) => events.push(event as SessionsEvent));

  return {
    index,
    scans: () => scans,
    totalReads: () => totalReads,
    reads: () => reads,
    set: (change) => Object.assign(parts, change),
    timers,
    poll,
    beats,
    events,
  };
}

/** Lets the pending promise work of the index run. No real time passes. */
async function settle(): Promise<void> {
  for (let step = 0; step < 20; step++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Fires a trigger the way the poll does, then lets the work finish. */
async function fire(harness: Rig, trigger: Trigger): Promise<void> {
  harness.index.trigger(trigger);
  await settle();
}

/** One heartbeat of a watcher, then the work of its full scan. */
async function beat(harness: Rig): Promise<void> {
  harness.beats.next({});
  await settle();
}

const rowsA = (...sessions: SessionSummary[]) => new Map([["/home/a", sessions]]);

describe("SessionIndex", () => {
  test("scan lists the sessions of every instance with the instance fields", async () => {
    const harness = rig({ instances: [inst("a"), inst("b")] });
    const ans = await harness.index.get();
    expect(ans.sessions.map((session) => session.id).sort()).toEqual(["s-a", "s-b"]);
    expect(defined(ans.sessions.find((session) => session.id === "s-a")).instance).toEqual({
      id: "a",
      name: "n-a",
      path: "/srv/a",
      state: "active",
    });
    expect(typeof ans.scannedAt).toBe("string");
  });

  test("an instance that cannot be read is left out and the scan still succeeds", async () => {
    const harness = rig({ instances: [inst("a"), inst("b")], failHome: new Set(["b"]) });
    const ans = await harness.index.get();
    expect(ans.sessions.map((session) => session.id)).toEqual(["s-a"]);
  });

  test("a get during the first scan waits for it and runs no second scan", async () => {
    let open!: () => void;
    const harness = rig({ gate: new Promise<void>((resolve) => (open = resolve)) });
    const first = harness.index.get();
    const second = harness.index.get();
    open();
    const [firstAnswer, secondAnswer] = await Promise.all([first, second]);
    expect(harness.scans()).toBe(1);
    expect(firstAnswer.sessions).toEqual(secondAnswer.sessions);
  });

  test("a failed scan keeps the old copy", async () => {
    const harness = rig();
    const first = await harness.index.get();
    harness.set({ failList: true });
    await harness.index.scan();
    expect((await harness.index.get()).sessions).toEqual(first.sessions);
  });

  test("get rejects with 503 when the first scan fails", async () => {
    const harness = rig({ failList: true });
    expect(await rejection(harness.index.get())).toMatchObject({ status: 503 });
  });

  test("get replaces the live status with a fresh read", async () => {
    const harness = rig();
    await harness.index.get();
    harness.set({ live: new Map([["/home/a", new Map([["s-a", { status: "busy", remoteControl: false }]])]]) });
    const ans = await harness.index.get();
    expect(ans.sessions[0].live).toEqual({ status: "busy", remoteControl: false });
    // The stored copy is not changed: with no live file the next answer has no live field again.
    harness.set({ live: new Map() });
    expect((await harness.index.get()).sessions[0].live).toBeUndefined();
  });

  test("trigger all runs a scan again after a running scan ends", async () => {
    let open!: () => void;
    const harness = rig({ gate: new Promise<void>((resolve) => (open = resolve)) });
    const first = harness.index.scan();
    harness.index.trigger({ scope: "all" });
    open();
    await first;
    await settle();
    expect(harness.scans()).toBe(2);
  });

  test("start scans once and emits one sessions event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    expect(harness.scans()).toBe(1);
    // The poll runs: the 300 s timer of the passive rate is pending.
    expect(harness.poll.pending()).toBe(1);
    expect(harness.events.length).toBe(1);
    expect(harness.events[0].type).toBe("sessions");
    const latest = defined(harness.index.latest());
    expect(latest.sessions.length).toBe(1);
    expect(latest.available).toBe(true);
    expect(latest.scannedAt).toBe(iso(T0));
  });

  test("no change gives no event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "all" });
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "all" });
    expect(harness.scans()).toBe(3);
    expect(harness.events.length).toBe(1);
  });

  test("a new session gives an event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a"), sess("s-new")) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions.map((session) => session.id).sort()).toEqual(["s-a", "s-new"]);
  });

  test("a rename gives an event", async () => {
    const harness = rig({ rows: rowsA(sess("s-a", { name: "a" })) });
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a", { name: "b" })) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions[0].name).toBe("b");
  });

  test("a removed session gives an event", async () => {
    const harness = rig({ rows: rowsA(sess("s-a"), sess("s-b")) });
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a")) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions.map((session) => session.id)).toEqual(["s-a"]);
  });

  test("scannedAt alone gives no event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(60_000);
    await fire(harness, { scope: "all" });
    expect(harness.scans()).toBe(2);
    expect(harness.events.length).toBe(1);
    expect(defined(harness.index.latest()).scannedAt).toBe(iso(T0));
  });

  test("a lastActiveAt move under 30 s gives no event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a", { lastActiveAt: iso(T0 + 29_999) })) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(1);
  });

  test("a lastActiveAt move of 30 s gives an event", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a", { lastActiveAt: iso(T0 + 30_000) })) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
  });

  test("creeping lastActiveAt emits at the third scan", async () => {
    // Each scan moves lastActiveAt by 10 s. The compare is against the last event, not the last scan,
    // so the moves add up: scans 2 and 3 give no event, scan 4 (+30 s from the event) gives one.
    const harness = rig();
    harness.index.start();
    await settle();
    const after: number[] = [harness.events.length];

    for (let step = 1; step <= 4; step++) {
      await harness.timers.advance(10_000);
      harness.set({ rows: rowsA(sess("s-a", { lastActiveAt: iso(T0 + step * 10_000) })) });
      await fire(harness, { scope: "all" });
      after.push(harness.events.length);
    }

    // after scan: 1, 2, 3, 4, 5
    expect(after).toEqual([1, 1, 1, 2, 2]);
  });

  test("an event carries the newest lastActiveAt", async () => {
    const harness = rig();
    harness.index.start();
    await settle();

    for (let step = 1; step <= 3; step++) {
      await harness.timers.advance(10_000);
      harness.set({ rows: rowsA(sess("s-a", { lastActiveAt: iso(T0 + step * 10_000) })) });
      await fire(harness, { scope: "all" });
    }

    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions[0].lastActiveAt).toBe(iso(T0 + 30_000));
  });

  test("a live trigger that turns a session idle emits", async () => {
    const harness = rig({ live: new Map([["/home/a", new Map([["s-a", { status: "busy", remoteControl: true }]])]]) });
    harness.index.start();
    await settle();
    expect(harness.events.length).toBe(1);
    expect(harness.events[0].sessions[0].live).toEqual({ status: "busy", remoteControl: true });
    await harness.timers.advance(1_000);
    harness.set({ live: new Map([["/home/a", new Map([["s-a", { status: "idle", remoteControl: true }]])]]) });
    await fire(harness, { scope: "live" });
    expect(harness.scans()).toBe(1);
    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions[0].live).toEqual({ status: "idle", remoteControl: true });
  });

  test("a live trigger before the first scan does nothing", async () => {
    const harness = rig();
    harness.index.trigger({ scope: "live" });
    await settle();
    expect(harness.scans()).toBe(0);
    expect(harness.events.length).toBe(0);
    expect(harness.index.latest()).toBeUndefined();
  });

  test("events are combined in 500 ms with the newest state", async () => {
    const harness = rig({ rows: rowsA(sess("s-a", { name: "a" })) });
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    harness.set({ rows: rowsA(sess("s-a", { name: "b" })) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2); // the last event is 1 s old: at once
    await harness.timers.advance(100);
    harness.set({ rows: rowsA(sess("s-a", { name: "c" })) });
    await fire(harness, { scope: "all" });
    await harness.timers.advance(100);
    harness.set({ rows: rowsA(sess("s-a", { name: "d" })) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
    await harness.timers.advance(299);
    await settle();
    expect(harness.events.length).toBe(2);
    await harness.timers.advance(1);
    await settle();
    expect(harness.events.length).toBe(3);
    expect(harness.events[2].sessions[0].name).toBe("d");
    expect(harness.timers.pending()).toBe(0);
  });

  test("an instance trigger rescans only that instance", async () => {
    const harness = rig({ instances: [inst("a"), inst("b")] });
    harness.index.start();
    await settle();
    expect(harness.reads().sort()).toEqual(["/home/a", "/home/b"]);
    await harness.timers.advance(1_000);
    harness.set({ rows: new Map([["/home/b", [sess("s-b", { name: "renamed" })]]]) });
    await fire(harness, { scope: "instance", id: "b" });
    expect(harness.reads().slice(2)).toEqual(["/home/b"]);
    expect(harness.events.length).toBe(2);
    const ids = harness.events[1].sessions
      .map((session) => `${session.instance.id}/${session.id}/${session.name ?? ""}`)
      .sort();
    expect(ids).toEqual(["a/s-a/", "b/s-b/renamed"]);
  });

  test("an instance trigger for an instance that is gone scans all", async () => {
    const harness = rig({ instances: [inst("a"), inst("b")] });
    harness.index.start();
    await settle();
    harness.set({ instances: [inst("a")] });
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "instance", id: "b" });
    expect(defined(harness.events.at(-1)).sessions.map((session) => session.id)).toEqual(["s-a"]);
  });

  test("a node with no claudeHome emits available false once and never scans", async () => {
    const harness = rig({}, { noHome: true });
    harness.index.start();
    await settle();
    harness.index.trigger({ scope: "all" });
    harness.index.trigger({ scope: "live" });
    await settle();
    expect(harness.scans()).toBe(0);
    // No poll runs.
    expect(harness.poll.pending()).toBe(0);
    expect(harness.events.length).toBe(1);
    expect(harness.events[0]).toMatchObject({ type: "sessions", available: false, sessions: [] });
    expect(typeof harness.events[0].scannedAt).toBe("string");
    expect(await rejection(harness.index.get())).toMatchObject({ status: 501 });
  });

  test("a beat makes the index read memory until the window ends", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    expect(harness.totalReads()).toBe(0);
    await beat(harness);
    expect(harness.totalReads()).toBe(1);
    await harness.poll.advance(WATCH_WINDOW_MS);
    await settle();
    const reads = harness.totalReads();
    await fire(harness, { scope: "all" });
    expect(harness.totalReads()).toBe(reads);
  });

  test("get does not start a scan", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    await harness.timers.advance(120_000);
    await harness.index.get();
    await settle();
    expect(harness.scans()).toBe(1);
  });

  test("stop stops the source and the combine timer", async () => {
    const harness = rig({ rows: rowsA(sess("s-a", { name: "a" })) });
    harness.index.start();
    await settle();
    harness.set({ rows: rowsA(sess("s-a", { name: "b" })) });
    await fire(harness, { scope: "all" }); // inside 500 ms of the first event: arms the combine timer
    expect(harness.timers.pending()).toBe(1);
    harness.index.stop();
    expect(harness.poll.pending()).toBe(0);
    expect(harness.beats.observed).toBe(false);
    expect(harness.timers.pending()).toBe(0);
  });

  test("a scan publishes sessions on the sink with the scan result", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    expect(harness.events.at(-1)).toEqual(defined(harness.index.latest()));
    expect(harness.events.length).toBe(1);
  });
});

describe("SessionIndex with memory", () => {
  const MiB = 1024 * 1024;
  const running = new Map([["/home/a", new Map([["s-a", { status: "busy", remoteControl: false }]])]]);
  const live = { status: "busy", remoteControl: false } as const;
  const totalsOf = (bytes: number) => new Map([["a\u0000s-a", bytes]]);

  /** A started index with one running session, watched, with one scan that read memory. */
  async function watched(bytes: number, rows = rowsA(sess("s-a", { live }))): Promise<Rig> {
    const harness = rig({ rows, live: running, totals: totalsOf(bytes) });
    harness.index.start();
    await settle();
    await harness.timers.advance(1_000);
    // The beat starts watching with a full scan at once, which reads the memory.
    await beat(harness);
    expect(defined(harness.events.at(-1)).sessions[0].memory).toBe(bytes);
    return harness;
  }

  const rescan = async (harness: Rig, bytes: number) => {
    harness.set({ totals: totalsOf(bytes) });
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "all" });
  };

  test("reads no memory while not active", async () => {
    const harness = rig({ live: running, totals: totalsOf(MiB) });
    harness.index.start();
    await settle();
    await fire(harness, { scope: "all" });
    await fire(harness, { scope: "instance", id: "a" });
    expect(harness.totalReads()).toBe(0);
    expect((await harness.index.get()).sessions[0].memory).toBeUndefined();
  });

  test("rows have no memory after the watcher left", async () => {
    const harness = await watched(100 * MiB);
    await harness.poll.advance(WATCH_WINDOW_MS);
    await settle();
    expect((await harness.index.get()).sessions[0].memory).toBeUndefined();
  });

  test("puts memory on running rows only", async () => {
    const harness = await watched(100 * MiB, rowsA(sess("s-a", { live }), sess("s-b")));
    harness.set({
      totals: new Map([
        ["a\u0000s-a", 100 * MiB],
        ["a\u0000s-b", MiB],
      ]),
    });
    await fire(harness, { scope: "instance", id: "a" });
    const { sessions } = await harness.index.get();
    expect(sessions.map((session) => [session.id, session.memory])).toEqual([
      ["s-a", 100 * MiB],
      ["s-b", undefined],
    ]);
    expect("memory" in sessions[1]).toBe(false);
  });

  test("a live trigger keeps the numbers", async () => {
    const harness = await watched(100 * MiB);
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "live" });
    expect(harness.totalReads()).toBe(1);
    expect((await harness.index.get()).sessions[0].memory).toBe(100 * MiB);
  });

  test("emits no event for a move of 15 MB", async () => {
    const harness = await watched(100 * MiB);
    const before = harness.events.length;
    await rescan(harness, 115 * MiB);
    expect(harness.events.length).toBe(before);
  });

  test("emits for 16 MB and 5 percent", async () => {
    const harness = await watched(100 * MiB);
    const before = harness.events.length;
    await rescan(harness, 116 * MiB);
    expect(harness.events.length).toBe(before + 1);
    expect(defined(harness.events.at(-1)).sessions[0].memory).toBe(116 * MiB);
  });

  test("keeps the numbers of the copy when there is no sample", async () => {
    const harness = await watched(100 * MiB);
    const before = harness.events.length;
    harness.set({ totals: undefined });
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "all" });
    await fire(harness, { scope: "instance", id: "a" });
    expect(harness.events.length).toBe(before);
    expect((await harness.index.get()).sessions[0].memory).toBe(100 * MiB);
    await harness.poll.advance(WATCH_WINDOW_MS);
    await settle();
    await fire(harness, { scope: "all" });
    expect((await harness.index.get()).sessions[0].memory).toBeUndefined();
  });

  test("when totals hangs, the scan still publishes after the timeout", async () => {
    const memory = new SessionMemory({
      catalog: { processes: () => Promise.resolve([{ sessionId: "s-a", pid: 10 }]) },
      reader: { read: () => new Promise(() => {}) },
      timeoutMs: 5,
    });
    const harness = rig({ rows: rowsA(sess("s-a", { live })), live: running }, { memory });
    // The beat comes before the first scan reads the memory, and its own scan follows that one.
    harness.index.start();
    harness.beats.next({});
    await harness.index.scan();
    expect(harness.events.length).toBe(1);
    expect(harness.events[0].sessions[0].memory).toBeUndefined();
  });

  test("drops memory when the live file is gone", async () => {
    const harness = await watched(100 * MiB);
    harness.set({ live: new Map() });
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "live" });
    const last = defined(harness.events.at(-1)).sessions[0];
    expect(last.live).toBeUndefined();
    expect("memory" in last).toBe(false);
  });
});

describe("capSessions", () => {
  const instance = { id: "a", name: "n-a", path: "/srv/a", state: "active" };
  const big = (count: number, pad = 300): SessionRow[] =>
    Array.from({ length: count }, (_item, index) => ({
      ...sess(`s-${index}`, { name: "x".repeat(pad), lastActiveAt: iso(T0 + ((index * 7919) % count) * 1_000) }),
      instance,
    }));
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  test("a small list comes back the same, with no truncated key", () => {
    const rows = big(3);
    const got = capSessions(rows);
    expect(got).toEqual({ sessions: rows });
    expect("truncated" in got).toBe(false);
  });

  test("a list over the cap keeps the newest rows that fit, in their order, and says truncated", () => {
    const rows = big(4_000);
    expect(bytes(rows)).toBeGreaterThan(1024 * 1024);
    const got = capSessions(rows);
    expect(got.truncated).toBe(true);
    const payload = { scannedAt: iso(T0), available: true, ...got };
    expect(bytes(payload)).toBeLessThanOrEqual(MAX_SESSIONS_BYTES);
    expect(got.sessions.length).toBeGreaterThan(1_500);
    expect(got.sessions.length).toBeLessThan(rows.length);
    const kept = new Set(got.sessions.map((row) => row.id));
    const oldestKept = Math.min(...got.sessions.map((row) => Date.parse(row.lastActiveAt)));
    for (const row of rows) if (!kept.has(row.id)) expect(Date.parse(row.lastActiveAt)).toBeLessThanOrEqual(oldestKept);
    expect(got.sessions).toEqual(rows.filter((row) => kept.has(row.id)));
  });

  test("multibyte text counts as bytes, not characters", () => {
    const rows = Array.from({ length: 10 }, (_item, index) => ({
      ...sess(`s-${index}`, { name: "\u00e9".repeat(100), lastActiveAt: iso(T0 + index) }),
      instance,
    }));
    const got = capSessions(rows, bytes({ scannedAt: iso(T0), available: true, truncated: true, sessions: rows }) - 1);
    expect(got.truncated).toBe(true);
    expect(got.sessions.map((row) => row.id)).toEqual(["s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7", "s-8", "s-9"]);
  });
});

describe("SessionIndex with a capped list", () => {
  const many = (count: number) =>
    rowsA(
      ...Array.from({ length: count }, (_item, index) =>
        sess(`s-${index}`, { name: "x".repeat(50), lastActiveAt: iso(T0 + index * 60_000) }),
      ),
    );

  test("a list over the cap is emitted truncated, and a later poll of the same list gives no new event", async () => {
    const harness = rig({ rows: many(40) }, { maxSessionsBytes: 2_000 });
    harness.index.start();
    await settle();
    expect(harness.events.length).toBe(1);
    expect(harness.events[0].truncated).toBe(true);
    expect(harness.events[0].sessions.map((session) => session.id)).toContain("s-39");
    expect(harness.events[0].sessions.map((session) => session.id)).not.toContain("s-0");
    await harness.timers.advance(1_000);
    await fire(harness, { scope: "all" });
    await fire(harness, { scope: "live" });
    expect(harness.events.length).toBe(1);
  });

  test("a change of truncated alone gives an event", async () => {
    const rows = many(40);
    const harness = rig({ rows }, { maxSessionsBytes: 2_000 });
    harness.index.start();
    await settle();
    const kept = harness.events[0].sessions.map((session) => session.id);
    await harness.timers.advance(1_000);
    // The same rows that were sent, now the whole list: nothing is cut any more.
    harness.set({ rows: rowsA(...defined(rows.get("/home/a")).filter((session) => kept.includes(session.id))) });
    await fire(harness, { scope: "all" });
    expect(harness.events.length).toBe(2);
    expect(harness.events[1].sessions.map((session) => session.id)).toEqual(kept);
    expect("truncated" in harness.events[1]).toBe(false);
  });

  test("a list under the cap has no truncated key", async () => {
    const harness = rig();
    harness.index.start();
    await settle();
    expect("truncated" in harness.events[0]).toBe(false);
  });
});
