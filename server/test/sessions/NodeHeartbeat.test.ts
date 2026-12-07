import { NEVER, Subject } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, test } from "bun:test";
import { BEAT_MS, NodeHeartbeat } from "../../src/sessions/NodeHeartbeat";
import type { Presence } from "../../src/shared/presence";
import type { SseMessage } from "../../src/shared/SseEdge";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { testHubBus } from "../hubbus";
import { defined } from "../support";

function setup(opts: { fail?: boolean; path?: string } = {}) {
  const timers = fakeTimers();
  const calls: { node: string; method: string; path: string; options: unknown }[] = [];
  const hosts = new Map<string, { client: { call: (m: string, p: string, o?: unknown) => Promise<unknown> } }>();
  const presence: Presence[] = [];
  const bus = testHubBus();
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
    bus.publish("host.presence", { ...entry });
  };

  const heartbeat = new NodeHeartbeat({
    ...(opts.path ? { path: opts.path } : {}),
    registry: { get: (id) => hosts.get(id) as never },
    presence: { list: () => presence },
    bus,
    local: {
      beat: () => {
        local++;
      },
    },
    scheduler: new TimersScheduler(timers, () => timers.now()),
  });
  /** One open stream: a viewer. */
  const open = () => (NEVER as Observable<SseMessage>).pipe(heartbeat.watched).subscribe();

  return { timers, calls, add, turn, heartbeat, open, bus, local: () => local };
}

describe("NodeHeartbeat", () => {
  test("a loop with its own path posts to it", () => {
    const rig = setup({ path: "/api/instance-watch" });
    rig.add("a");
    rig.open();
    expect(rig.calls.map((call) => call.path)).toEqual(["/api/instance-watch"]);
  });

  test("the first stream beats at once", () => {
    const rig = setup();
    rig.add("a");
    rig.open();
    expect(rig.calls).toEqual([
      { node: "a", method: "POST", path: "/api/sessions/watch", options: { json: {}, timeoutMs: 3_000 } },
    ]);
  });

  test("it beats every 20 s while a viewer is open", async () => {
    const rig = setup();
    rig.add("a");
    rig.open();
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
    rig.open();
    rig.open();
    expect(rig.timers.pending()).toBe(1);
    await rig.timers.advance(40_000);
    expect(rig.calls.length).toBe(3);
  });

  test("closed() of the last viewer stops the loop", async () => {
    const rig = setup();
    rig.add("a");
    const first = rig.open();
    const second = rig.open();
    first.unsubscribe();
    expect(rig.timers.pending()).toBe(1);
    second.unsubscribe();
    expect(rig.timers.pending()).toBe(0);
    await rig.timers.advance(60_000);
    expect(rig.calls.length).toBe(1);
  });

  test("a node that is not online gets no beat", async () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.add("b", "restarting");
    rig.open();
    await rig.timers.advance(BEAT_MS);
    expect(rig.calls).toEqual([]);
  });

  test("a node that turns online gets a beat at once while a viewer is open", () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.open();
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
    rig.open();
    expect(rig.local()).toBe(1);
    await rig.timers.advance(BEAT_MS);
    expect(rig.local()).toBe(2);
    expect(rig.calls).toEqual([]);
  });

  test("a failed call does not stop the loop", async () => {
    const rig = setup({ fail: true });
    rig.add("a");
    rig.open();
    await rig.timers.advance(BEAT_MS * 2);
    expect(rig.calls.length).toBe(3);
    expect(rig.timers.pending()).toBe(1);
  });

  test("stop() clears the timer and the presence subscription", () => {
    const rig = setup();
    rig.add("a", "offline");
    rig.open();
    rig.heartbeat.stop();
    expect(rig.timers.pending()).toBe(0);
    expect(rig.bus.open("host.presence")).toBe(0);
    rig.turn("a", "online");
    expect(rig.calls).toEqual([]);
  });

  test("stop() ends the beats while a stream is open", async () => {
    const rig = setup();
    rig.add("a");
    const source = new Subject<SseMessage>();
    const got: SseMessage[] = [];
    const stream = source.pipe(rig.heartbeat.watched).subscribe((message) => got.push(message));
    rig.heartbeat.stop();
    await rig.timers.advance(BEAT_MS * 3);
    expect(rig.calls.length).toBe(1);
    expect(rig.local()).toBe(1);
    source.next({ event: "host", data: 1 });
    expect(got).toEqual([{ event: "host", data: 1 }]);
    expect(stream.closed).toBe(false);
    rig.open();
    expect(rig.calls.length).toBe(1);
    stream.unsubscribe();
  });
});
