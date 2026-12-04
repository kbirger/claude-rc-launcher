import { describe, expect, test } from "bun:test";
import { BEAT_MS, createBeatLoop } from "../../src/sessions/beat";
import type { Presence } from "../../src/shared/presence";
import { fakeTimers } from "../faketimers";
import { defined } from "../support";

function setup(opts: { fail?: boolean; path?: string } = {}) {
  const timers = fakeTimers();
  const calls: { node: string; method: string; path: string; options: unknown }[] = [];
  const hosts = new Map<string, { client: { call: (m: string, p: string, o?: unknown) => Promise<unknown> } }>();
  const presence: Presence[] = [];
  const subs = new Set<(presence: Presence) => void>();
  let local = 0;

  const add = (id: string, status: Presence["status"] = "online") => {
    hosts.set(id, {
      client: {
        call: (method, path, options) => {
          calls.push({ node: id, method, path, options });
          if (opts.fail) return Promise.reject(new Error("down"));
          return Promise.resolve({ status: 204, body: null });
        },
      },
    });
    presence.push({ host: id, status, at: "t" });
  };

  const turn = (id: string, status: Presence["status"]) => {
    const entry = defined(presence.find((item) => item.host === id));
    entry.status = status;
    for (const subscriber of subs) subscriber({ ...entry });
  };

  const loop = createBeatLoop({
    ...(opts.path ? { path: opts.path } : {}),
    registry: {
      list: () => [...hosts.keys()].map((id) => hosts.get(id)) as never,
      get: (id) => hosts.get(id) as never,
    },
    presence: { list: () => presence, onChange: (fn) => (subs.add(fn), () => void subs.delete(fn)) },
    local: {
      beat: () => {
        local++;
      },
    },
    timers,
  });
  return { timers, calls, add, turn, loop, local: () => local };
}

describe("beat loop", () => {
  test("a loop with its own path posts to it", () => {
    const rig = setup({ path: "/api/instance-watch" });
    rig.add("a");
    rig.loop.opened();
    expect(rig.calls.map((call) => call.path)).toEqual(["/api/instance-watch"]);
  });

  test("the first opened() beats at once", () => {
    const rig = setup();
    rig.add("a");
    rig.loop.opened();
    expect(rig.calls).toEqual([
      { node: "a", method: "POST", path: "/api/sessions/watch", options: { json: {}, timeoutMs: 3_000 } },
    ]);
  });

  test("it beats every 20 s while a viewer is open", async () => {
    const rig = setup();
    rig.add("a");
    rig.loop.opened();
    await rig.timers.advance(BEAT_MS - 1);
    expect(rig.calls.length).toBe(1);
    await rig.timers.advance(1);
    expect(rig.calls.length).toBe(2);
    await rig.timers.advance(BEAT_MS);
    expect(rig.calls.length).toBe(3);
  });

  test("two viewers give one loop", async () => {
    const rig = setup();
    rig.add("a");
    rig.loop.opened();
    rig.loop.opened();
    expect(rig.loop.viewers()).toBe(2);
    await rig.timers.advance(40_000);
    expect(rig.calls.length).toBe(3);
  });

  test("closed() of the last viewer stops the loop", async () => {
    const rig = setup();
    rig.add("a");
    rig.loop.opened();
    rig.loop.opened();
    rig.loop.closed();
    expect(rig.timers.pending()).toBe(1);
    rig.loop.closed();
    expect(rig.timers.pending()).toBe(0);
    await rig.timers.advance(60_000);
    expect(rig.calls.length).toBe(1);
  });

  test("closed() below zero keeps the count at zero", () => {
    const rig = setup();
    rig.loop.closed();
    rig.loop.closed();
    expect(rig.loop.viewers()).toBe(0);
    rig.loop.opened();
    expect(rig.loop.viewers()).toBe(1);
  });

  test("a node that is not online gets no beat", async () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.add("b", "restarting");
    rig.loop.opened();
    await rig.timers.advance(BEAT_MS);
    expect(rig.calls).toEqual([]);
  });

  test("a node that turns online gets a beat at once while a viewer is open", () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.loop.opened();
    rig.turn("a", "online");
    expect(rig.calls.map((call) => call.node)).toEqual(["a"]);
  });

  test("a node that turns online gets no beat with no viewer", () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.turn("a", "online");
    expect(rig.calls).toEqual([]);
  });

  test("the local flag gets a beat with no network call", async () => {
    const rig = setup();
    rig.loop.opened();
    expect(rig.local()).toBe(1);
    await rig.timers.advance(BEAT_MS);
    expect(rig.local()).toBe(2);
    expect(rig.calls).toEqual([]);
  });

  test("a failed call does not stop the loop", async () => {
    const rig = setup({ fail: true });
    rig.add("a");
    rig.loop.opened();
    await rig.timers.advance(BEAT_MS * 2);
    expect(rig.calls.length).toBe(3);
    expect(rig.timers.pending()).toBe(1);
  });

  test("stop() clears the timer and the presence subscription", () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.loop.opened();
    rig.loop.stop();
    expect(rig.timers.pending()).toBe(0);
    rig.turn("a", "online");
    expect(rig.calls).toEqual([]);
  });
});
