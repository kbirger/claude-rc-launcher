// The loop of one host on its own: presence, reconnect waits and the silence guard. nodewatcher.test.ts checks the
// fleet that starts one loop for each host.
import { describe, expect, test } from "bun:test";
import { HostStreamWatcher } from "../../src/hosts/HostStreamWatcher";
import type { HubTopics } from "../../src/hosts/hubTopics";
import { NodeClock } from "../../src/hosts/NodeClock";
import { PresenceBoard } from "../../src/hosts/PresenceBoard";
import { MessageBus } from "../../src/shared/MessageBus";
import type { Presence } from "../../src/shared/presence";
import { UpdateLog } from "../../src/updates/UpdateLog";
import { Clock, FakeNode, HostError, T0, flush } from "./fakenode";

/** One watcher of the host `nas`, running. `pre` sets up the node before the first connect. */
function setup(options: { random?: () => number; pre?: (node: FakeNode) => void } = {}) {
  const clock = new Clock();
  const node = new FakeNode(clock);
  options.pre?.(node);
  const bus = new MessageBus<HubTopics>();
  const presence: Presence[] = [];
  bus.subscribe("host.presence", (item) => presence.push(item));
  const nodeClock = new NodeClock({ now: clock.now, sleep: clock.sleep, random: options.random ?? (() => 0) });
  const board = new PresenceBoard(bus, nodeClock);
  const stop = new AbortController();
  const watcher = new HostStreamWatcher({
    host: "nas",
    signal: stop.signal,
    board,
    bus,
    clock: nodeClock,
    log: new UpdateLog({ now: clock.now }),
    clientOf: (host) => (host === "nas" ? node.client : undefined),
  });
  void watcher.run();
  const statuses = () => presence.map((item) => item.status);

  return { clock, node, presence, statuses, board, stop };
}

describe("HostStreamWatcher presence", () => {
  test("a stream that ends gives offline", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot();
    await flush();
    rig.node.last.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  test("a drop after a restarting step gives restarting, then offline after 90 seconds without a connection", async () => {
    const rig = setup();
    await flush();
    const conn = rig.node.last;
    conn.snapshot();
    conn.push("step", { step: "restarting" });
    await flush();
    conn.fail(new HostError("nas", "bad response")); // a reset in the middle of the stream
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    for (let attempt = 0; attempt < 20; attempt++) rig.node.failures.push(new HostError("nas", "unreachable"));
    await rig.clock.advance(89_000);
    expect(rig.statuses()).toEqual(["online", "restarting"]); // no new event for each retry
    await rig.clock.advance(2_000);
    expect(rig.statuses()).toEqual(["online", "restarting", "offline"]);
    expect(rig.board.list()[0].reason).toBe("unreachable");
  });

  test("a node that comes back after a restart is online again", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot("1.0.0");
    rig.node.last.push("step", { step: "restarting" });
    rig.node.last.close();
    await flush();
    rig.node.failures.push(new HostError("nas", "unreachable"));
    await rig.clock.advance(5_000);
    rig.node.last.snapshot("2.0.0");
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting", "online"]);
    expect(rig.board.list()[0].version).toBe("2.0.0");
  });

  test("a drop after another step gives offline", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot();
    rig.node.last.push("step", { step: "installing" });
    rig.node.last.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  const cases: [string, "offline" | "error"][] = [
    ["unreachable", "offline"],
    ["timeout", "offline"],
    ["rejected our credentials", "error"],
    ["certificate mismatch", "error"],
    ["bad response", "error"],
  ];

  for (const [reason, status] of cases) {
    test(`the class ${reason} gives ${status} with the reason`, async () => {
      const rig = setup({ pre: (node) => node.failures.push(new HostError("nas", reason as HostError["reason"])) });
      await flush();
      expect(rig.presence[0]).toMatchObject({ host: "nas", status, reason });
    });
  }

  test("a version change while online is a new presence", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot("1");
    rig.node.last.snapshot("1");
    rig.node.last.snapshot("2");
    await flush();
    expect(rig.presence.map((item) => [item.status, item.version])).toEqual([
      ["online", "1"],
      ["online", "2"],
    ]);
  });

  test("a reset in the middle of the stream is a drop: offline, never error", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot("1");
    await flush();
    rig.node.last.fail(new HostError("nas", "unreachable"));
    await flush();
    expect(rig.presence.map((item) => [item.status, item.reason])).toEqual([
      ["online", undefined],
      ["offline", "unreachable"],
    ]);
  });

  test("a mid-stream protocol error gives error", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot("1");
    await flush();
    rig.node.last.fail(new HostError("nas", "bad response"));
    await flush();
    expect(rig.presence.map((item) => [item.status, item.reason])).toEqual([
      ["online", undefined],
      ["error", "bad response"],
    ]);
  });

  test("a bad snapshot is an error and does not throw out of the watcher", async () => {
    const rig = setup();
    await flush();
    rig.node.last.queue.push({ event: "snapshot", data: "{not json" });
    rig.node.last.wake?.();
    await flush();
    expect(rig.statuses()).toEqual(["error"]);
    await rig.clock.advance(1_000);
    expect(rig.node.conns.length).toBe(2);
  });

  test("an abort ends the loop: no new connect and no new presence", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot();
    await flush();
    rig.stop.abort();
    await rig.clock.advance(60_000);
    expect(rig.node.opens.length).toBe(1);
    expect(rig.statuses()).toEqual(["online"]);
  });
});

describe("HostStreamWatcher reconnect", () => {
  test("waits follow 1, 2, 5, 10, 30 and 30 seconds", async () => {
    const rig = setup({
      pre: (node) => node.failures.push(...Array.from({ length: 10 }, () => new HostError("nas", "unreachable"))),
    });
    await rig.clock.advance(120_000);
    expect(rig.node.opens.slice(0, 7).map((time) => (time - T0) / 1000)).toEqual([0, 1, 3, 8, 18, 48, 78]);
  });

  test("jitter adds up to 20 percent", async () => {
    const rig = setup({
      random: () => 0.999,
      pre: (node) => node.failures.push(...Array.from({ length: 4 }, () => new HostError("nas", "unreachable"))),
    });
    await rig.clock.advance(60_000);
    const seconds = rig.node.opens.map((time) => (time - T0) / 1000);
    const gaps = seconds.slice(1).map((time, index) => time - seconds[index]);
    const base = [1, 2, 5, 10];
    gaps.slice(0, 4).forEach((gap, index) => {
      expect(gap).toBeGreaterThanOrEqual(base[index]);
      expect(gap).toBeLessThanOrEqual(base[index] * 1.2);
    });
    expect(gaps[3]).toBeGreaterThan(10);
  });

  test("a good connection resets the wait", async () => {
    const rig = setup({
      pre: (node) =>
        node.failures.push(
          new HostError("nas", "unreachable"),
          new HostError("nas", "unreachable"),
          new HostError("nas", "unreachable"),
        ),
    });
    await rig.clock.advance(1_000 + 2_000 + 5_000 + 100);
    rig.node.last.snapshot();
    await flush();
    const count = rig.node.opens.length;

    for (let beat = 0; beat < 2; beat++) {
      await rig.clock.advance(15_000);
      rig.node.last.keepalive();
    }

    rig.node.last.close();
    await flush();
    await rig.clock.advance(999);
    expect(rig.node.opens.length).toBe(count);
    await rig.clock.advance(2);
    expect(rig.node.opens.length).toBe(count + 1);
  });
});

describe("HostStreamWatcher silence", () => {
  test("a stream that sends nothing is aborted after 45 seconds and counts as a drop", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot();
    await rig.clock.advance(44_000);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.node.last.aborted).toBe(false);
    const first = rig.node.last;
    await rig.clock.advance(1_500);
    expect(first.aborted).toBe(true);
    expect(rig.statuses()).toEqual(["online", "offline"]);
    await rig.clock.advance(2_000);
    expect(rig.node.conns.length).toBe(2);
  });

  test("a stream that sends only keepalive comments for 100 seconds stays online", async () => {
    const rig = setup();
    await flush();
    rig.node.last.snapshot();

    for (let beat = 0; beat < 7; beat++) {
      await rig.clock.advance(15_000);
      rig.node.last.keepalive();
    }

    expect(rig.clock.nowMs - T0).toBe(105_000);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.node.conns.length).toBe(1);
    expect(rig.node.last.aborted).toBe(false);
    await rig.clock.advance(46_000); // then the keepalives stop
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  test("a connect that hangs is aborted after 45 seconds", async () => {
    const rig = setup();
    await flush();
    const first = rig.node.last; // opened, but sends nothing at all
    await rig.clock.advance(46_000);
    expect(first.aborted).toBe(true);
    expect(rig.statuses()).toEqual(["offline"]);
  });
});
