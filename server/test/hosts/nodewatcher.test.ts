import { describe, expect, test } from "bun:test";
import type { HostConfig } from "../../src/config/parse";
import { HostError } from "../../src/hosts/client";
import type { HostClient } from "../../src/hosts/client";
import type { HostEntry } from "../../src/hosts/HostRegistry";
import { createNodeWatchers } from "../../src/hosts/nodewatcher";
import type { SessionsPayload } from "../../src/sessions";
import type { Presence } from "../../src/shared/presence";
import type { SseEvent } from "../../src/shared/ssereader";
import { UpdateLog } from "../../src/updates/UpdateLog";
import { asyncItems, defined } from "../support";

type StepEvent = Parameters<Parameters<typeof createNodeWatchers>[0]["onStep"]>[1];

const flush = async () => {
  for (let step = 0; step < 4; step++) await new Promise((resolve) => setImmediate(resolve));
};

class Clock {
  nowMs = Date.UTC(2026, 10, 10, 10, 0, 0);
  timers: { at: number; fn: () => void }[] = [];
  now = () => new Date(this.nowMs);
  sleep = (ms: number) => new Promise<void>((resolve) => this.timers.push({ at: this.nowMs + ms, fn: resolve }));
  async advance(ms: number) {
    const end = this.nowMs + ms;

    for (;;) {
      await flush();
      const due = this.timers.filter((timer) => timer.at <= end).sort((first, second) => first.at - second.at)[0] as
        { at: number; fn: () => void } | undefined;
      if (!due) break;
      this.timers.splice(this.timers.indexOf(due), 1);
      this.nowMs = Math.max(this.nowMs, due.at);
      due.fn();
    }

    this.nowMs = end;
    await flush();
  }
}

class Conn {
  queue: SseEvent[] = [];
  wake?: () => void;
  closed = false;
  error?: Error;
  constructor(
    public signal: AbortSignal,
    private onActivity?: () => void,
  ) {}
  get aborted() {
    return this.signal.aborted;
  }
  push(event: string, data: unknown) {
    this.queue.push({ event, data: JSON.stringify(data) });
    this.onActivity?.();
    this.wake?.();
  }
  snapshot(version = "1.0.0", update: unknown = null) {
    this.push("snapshot", { version, update });
  }
  keepalive() {
    this.onActivity?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  fail(error: Error) {
    this.error = error;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<SseEvent> {
    for (;;) {
      if (this.signal.aborted) return;
      if (this.error) throw this.error;

      const next = this.queue.shift();

      if (next) {
        yield next;
        continue;
      }

      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    }
  }
}

class FakeNode {
  conns: Conn[] = [];
  opens: number[] = [];
  failures: Error[] = [];
  constructor(private clock: Clock) {}
  client: HostClient = {
    call: () => Promise.resolve({ status: 200, body: {} }),
    stream: (_path, options) => {
      this.opens.push(this.clock.nowMs);
      const failure = this.failures.shift();
      if (failure) return Promise.reject(failure);
      const conn = new Conn(options?.signal ?? new AbortController().signal, options?.onActivity);
      this.conns.push(conn);
      return Promise.resolve(conn);
    },
  };
  get last() {
    return this.conns[this.conns.length - 1];
  }
}

function fakeRegistry() {
  const entries = new Map<string, HostEntry>();
  const subs = new Set<(change: { type: "added" | "removed" | "renamed"; id: string }) => void>();
  return {
    list: () => [...entries.values()],
    get: (id: string) => entries.get(id),
    onChange: (fn: (change: { type: "added" | "removed" | "renamed"; id: string }) => void) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    add(id: string, client: HostClient) {
      const host: HostConfig = { id, name: id, url: "https://x", ca: "", auth: { type: "hub_key" } };
      entries.set(id, { host, client, source: "managed" });
      for (const subscriber of subs) subscriber({ type: "added", id });
    },
    remove(id: string) {
      entries.delete(id);
      for (const subscriber of subs) subscriber({ type: "removed", id });
    },
    rename(id: string, name: string) {
      const entry = defined(entries.get(id));
      entries.set(id, { ...entry, host: { ...entry.host, name } });
      for (const subscriber of subs) subscriber({ type: "renamed", id });
    },
    subs,
  };
}

function setup(
  ids: string[] = ["nas"],
  options: {
    random?: () => number;
    onStep?: (host: string, event: StepEvent) => void;
    onSessions?: (host: string, payload: SessionsPayload) => void;
    onInstances?: (host: string, payload: unknown) => void;
    pre?: (nodes: Record<string, FakeNode>) => void;
    onSsh?: (host: string, event: string, data: unknown) => void;
    onSudo?: (host: string, event: string, data: unknown) => void;
    onOnline?: (host: string) => void;
    onOffline?: (host: string) => void;
    onRemoved?: (host: string) => void;
  } = {},
) {
  const clock = new Clock();
  const reg = fakeRegistry();
  const nodes: Record<string, FakeNode> = {};

  for (const id of ids) {
    nodes[id] = new FakeNode(clock);
  }

  options.pre?.(nodes);
  for (const id of ids) reg.add(id, nodes[id].client);
  const log = new UpdateLog({ now: clock.now });
  const presence: Presence[] = [];
  const steps: [string, StepEvent][] = [];
  const sessions: [string, SessionsPayload][] = [];
  const watchers = createNodeWatchers({
    registry: reg,
    log,
    onPresence: (item) => presence.push(item),
    onSessions: (host, payload) => {
      sessions.push([host, payload]);
      options.onSessions?.(host, payload);
    },
    onStep: (host, event) => {
      steps.push([host, event]);
      options.onStep?.(host, event);
    },
    ...(options.onInstances ? { onInstances: options.onInstances } : {}),
    ...(options.onSsh ? { onSsh: options.onSsh } : {}),
    ...(options.onSudo ? { onSudo: options.onSudo } : {}),
    ...(options.onOnline ? { onOnline: options.onOnline } : {}),
    ...(options.onOffline ? { onOffline: options.onOffline } : {}),
    ...(options.onRemoved ? { onRemoved: options.onRemoved } : {}),
    now: clock.now,
    sleep: clock.sleep,
    random: options.random ?? (() => 0),
  });
  const statuses = (host = "nas") => presence.filter((item) => item.host === host).map((item) => item.status);
  return { clock, reg, nodes, log, presence, steps, sessions, watchers, statuses };
}

describe("createNodeWatchers presence", () => {
  test("a connect gives online with the version from the snapshot", async () => {
    const rig = setup();
    await flush();
    expect(rig.presence).toEqual([]);
    rig.nodes.nas.last.snapshot("2.3.4");
    await flush();
    expect(rig.presence).toEqual([
      { host: "nas", status: "online", version: "2.3.4", at: rig.clock.now().toISOString() },
    ]);
    expect(rig.watchers.presence()).toEqual(rig.presence);
  });

  test("a renamed host keeps its stream and its presence", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot("2.3.4");
    await flush();
    rig.reg.rename("nas", "Big NAS");
    await flush();
    expect(rig.nodes.nas.last.aborted).toBe(false);
    expect(rig.nodes.nas.conns.length).toBe(1);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.watchers.presence().map((item) => item.status)).toEqual(["online"]);
  });

  test("a stream that ends gives offline", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    await flush();
    rig.nodes.nas.last.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  test("a drop after a restarting step gives restarting, then offline after 90 seconds without a connection", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("step", { step: "restarting" });
    await flush();
    conn.fail(new HostError("nas", "bad response")); // a reset in the middle of the stream
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    for (let attempt = 0; attempt < 20; attempt++) rig.nodes.nas.failures.push(new HostError("nas", "unreachable"));
    await rig.clock.advance(89_000);
    expect(rig.statuses()).toEqual(["online", "restarting"]); // no new event for each retry
    await rig.clock.advance(2_000);
    expect(rig.statuses()).toEqual(["online", "restarting", "offline"]);
    expect(rig.watchers.presence()[0].reason).toBe("unreachable");
  });

  test("a node that comes back after a restart is online again", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot("1.0.0");
    rig.nodes.nas.last.push("step", { step: "restarting" });
    rig.nodes.nas.last.close();
    await flush();
    rig.nodes.nas.failures.push(new HostError("nas", "unreachable"));
    await rig.clock.advance(5_000);
    rig.nodes.nas.last.snapshot("2.0.0");
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting", "online"]);
    expect(rig.watchers.presence()[0].version).toBe("2.0.0");
  });

  test("a drop after another step gives offline", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("step", { step: "installing" });
    rig.nodes.nas.last.close();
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
      const rig = setup(["nas"], {
        pre: (nodes) => nodes.nas.failures.push(new HostError("nas", reason as HostError["reason"])),
      });
      await flush();
      expect(rig.presence[0]).toMatchObject({ host: "nas", status, reason });
    });
  }

  test("a version change while online is a new presence", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot("1");
    rig.nodes.nas.last.snapshot("1");
    rig.nodes.nas.last.snapshot("2");
    await flush();
    expect(rig.presence.map((item) => [item.status, item.version])).toEqual([
      ["online", "1"],
      ["online", "2"],
    ]);
  });

  test("a reset in the middle of the stream is a drop: offline, never error", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot("1");
    await flush();
    rig.nodes.nas.last.fail(new HostError("nas", "unreachable"));
    await flush();
    expect(rig.presence.map((item) => [item.status, item.reason])).toEqual([
      ["online", undefined],
      ["offline", "unreachable"],
    ]);
  });

  test("a mid-stream protocol error gives error", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot("1");
    await flush();
    rig.nodes.nas.last.fail(new HostError("nas", "bad response"));
    await flush();
    expect(rig.presence.map((item) => [item.status, item.reason])).toEqual([
      ["online", undefined],
      ["error", "bad response"],
    ]);
  });

  test("a bad snapshot is an error and does not throw out of the watcher", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.queue.push({ event: "snapshot", data: "{not json" });
    rig.nodes.nas.last.wake?.();
    await flush();
    expect(rig.statuses()).toEqual(["error"]);
    await rig.clock.advance(1_000);
    expect(rig.nodes.nas.conns.length).toBe(2);
  });
});

describe("createNodeWatchers reconnect", () => {
  test("waits follow 1, 2, 5, 10, 30 and 30 seconds", async () => {
    const rig = setup(["nas"], {
      pre: (nodes) => nodes.nas.failures.push(...Array.from({ length: 10 }, () => new HostError("nas", "unreachable"))),
    });
    await rig.clock.advance(120_000);
    const t0 = Date.UTC(2026, 10, 10, 10, 0, 0);
    expect(rig.nodes.nas.opens.slice(0, 7).map((time) => (time - t0) / 1000)).toEqual([0, 1, 3, 8, 18, 48, 78]);
  });

  test("jitter adds up to 20 percent", async () => {
    const rig = setup(["nas"], {
      random: () => 0.999,
      pre: (nodes) => nodes.nas.failures.push(...Array.from({ length: 4 }, () => new HostError("nas", "unreachable"))),
    });
    await rig.clock.advance(60_000);
    const t0 = Date.UTC(2026, 10, 10, 10, 0, 0);
    const seconds = rig.nodes.nas.opens.map((time) => (time - t0) / 1000);
    const gaps = seconds.slice(1).map((time, index) => time - seconds[index]);
    const base = [1, 2, 5, 10];
    gaps.slice(0, 4).forEach((gap, index) => {
      expect(gap).toBeGreaterThanOrEqual(base[index]);
      expect(gap).toBeLessThanOrEqual(base[index] * 1.2);
    });
    expect(gaps[3]).toBeGreaterThan(10);
  });

  test("a good connection resets the wait", async () => {
    const rig = setup(["nas"], {
      pre: (nodes) =>
        nodes.nas.failures.push(
          new HostError("nas", "unreachable"),
          new HostError("nas", "unreachable"),
          new HostError("nas", "unreachable"),
        ),
    });
    await rig.clock.advance(1_000 + 2_000 + 5_000 + 100);
    rig.nodes.nas.last.snapshot();
    await flush();
    const count = rig.nodes.nas.opens.length;

    for (let beat = 0; beat < 2; beat++) {
      await rig.clock.advance(15_000);
      rig.nodes.nas.last.keepalive();
    }

    rig.nodes.nas.last.close();
    await flush();
    await rig.clock.advance(999);
    expect(rig.nodes.nas.opens.length).toBe(count);
    await rig.clock.advance(2);
    expect(rig.nodes.nas.opens.length).toBe(count + 1);
  });
});

describe("createNodeWatchers silence", () => {
  test("a stream that sends nothing is aborted after 45 seconds and counts as a drop", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    await rig.clock.advance(44_000);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.nodes.nas.last.aborted).toBe(false);
    const first = rig.nodes.nas.last;
    await rig.clock.advance(1_500);
    expect(first.aborted).toBe(true);
    expect(rig.statuses()).toEqual(["online", "offline"]);
    await rig.clock.advance(2_000);
    expect(rig.nodes.nas.conns.length).toBe(2);
  });

  test("a stream that sends only keepalive comments for 100 seconds stays online", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();

    for (let beat = 0; beat < 7; beat++) {
      await rig.clock.advance(15_000);
      rig.nodes.nas.last.keepalive();
    }

    expect(rig.clock.nowMs - Date.UTC(2026, 10, 10, 10, 0, 0)).toBe(105_000);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.nodes.nas.conns.length).toBe(1);
    expect(rig.nodes.nas.last.aborted).toBe(false);
    await rig.clock.advance(46_000); // then the keepalives stop
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  test("a connect that hangs is aborted after 45 seconds", async () => {
    const rig = setup();
    await flush();
    const first = rig.nodes.nas.last; // opened, but sends nothing at all
    await rig.clock.advance(46_000);
    expect(first.aborted).toBe(true);
    expect(rig.statuses()).toEqual(["offline"]);
  });
});

describe("createNodeWatchers events", () => {
  test("a log event goes to the update log, a step event goes to onStep", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "hello", at: "2026-11-10T10:00:00.000Z" });
    conn.push("step", { step: "verifying", to: "2.0.0", client: "/x", detail: "d" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["hello"]);
    expect(rig.steps).toEqual([["nas", { step: "verifying", to: "2.0.0", client: "/x", detail: "d" }]]);
  });

  test("the helper and authentik steps, and unknown extra fields, reach onStep", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("step", { step: "installing-helper", extra: 1 });
    conn.push("step", { step: "applying-authentik" });
    await flush();
    expect(rig.steps.map(([, event]) => event.step)).toEqual(["installing-helper", "applying-authentik"]);
  });

  test("ssh events reach onSsh and offline reaches onOffline", async () => {
    const seen: string[] = [];
    const rig = setup(["nas"], {
      onSsh: (host, event, data) => seen.push(`${host} ${event} ${JSON.stringify(data)}`),
      onOnline: (host) => seen.push(`online ${host}`),
      onOffline: (host) => seen.push(`offline ${host}`),
    });
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("ssh.request", { requestId: "r1", instanceId: "i1", targetId: "nas" });
    conn.push("ssh.sign", { signId: "s1" });
    conn.push("ssh.broken", "not an object");
    await flush();
    conn.close();
    await flush();
    expect(seen).toEqual([
      "online nas",
      'nas ssh.request {"requestId":"r1","instanceId":"i1","targetId":"nas"}',
      'nas ssh.sign {"signId":"s1"}',
      "offline nas",
    ]);
  });

  test("sudo events reach onSudo", async () => {
    const seen: string[] = [];
    const rig = setup(["nas"], {
      onSudo: (host, event, data) => seen.push(`${host} ${event} ${JSON.stringify(data)}`),
    });
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("sudo.request", { requestId: "r1", instanceId: "i1", nonce: "n" });
    conn.push("sudo.instance-off", { instanceId: "i1" });
    conn.push("sudo.broken", "not an object");
    await flush();
    expect(seen).toEqual([
      'nas sudo.request {"requestId":"r1","instanceId":"i1","nonce":"n"}',
      'nas sudo.instance-off {"instanceId":"i1"}',
    ]);
  });

  test("a downloading step clears the lines of that host first", async () => {
    let seen: number | undefined;
    const rig = setup(["nas", "pi"], { onStep: () => (seen = rig.log.get("nas").length) });
    await flush();
    rig.log.add("pi", "keep");
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "old", at: "t" });
    conn.push("step", { step: "downloading", to: "2.0.0" });
    conn.push("log", { line: "new", at: "t2" });
    await flush();
    expect(seen).toBe(0);
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["new"]);
    expect(rig.log.get("pi").map((entry) => entry.line)).toEqual(["keep"]);
  });

  test("lines that the node replays after a reconnect are not added twice", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "a", at: "t1" });
    conn.push("log", { line: "b", at: "t2" });
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "a", at: "t1" });
    conn.push("log", { line: "b", at: "t2" });
    conn.push("log", { line: "c", at: "t3" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["a", "b", "c"]);
  });

  test("a 1 MiB `at` and a 1 MiB line are stored small, and a replay of them is still deduped; a 1 MiB version is cut", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    const big = "z".repeat(1024 * 1024);
    conn.snapshot(big);
    conn.push("log", { line: big, at: big });
    conn.push("log", { line: "b", at: "not a time" });
    await flush();
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot("1.0.0");
    conn.push("log", { line: big, at: big });
    conn.push("log", { line: "b", at: "not a time" });
    await flush();
    const lines = rig.log.get("nas");
    expect(lines.map((entry) => entry.line.length)).toEqual([500, 1]);
    expect(lines.every((entry) => entry.at.length <= 40)).toBe(true);
    expect(rig.presence[0].version).toHaveLength(64);
  });

  test("the lines of the hub survive a node that restarts with an empty buffer", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "a", at: "t1" });
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    rig.nodes.nas.last.snapshot();
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["a"]);
  });
});

describe("createNodeWatchers registry", () => {
  test("add starts a watcher, remove stops it, clears its lines and drops its presence", async () => {
    const rig = setup([]);
    const pi = new FakeNode(rig.clock);
    rig.reg.add("pi", pi.client);
    await flush();
    pi.last.snapshot();
    pi.last.push("log", { line: "x", at: "t" });
    await flush();
    expect(rig.watchers.presence().map((item) => item.host)).toEqual(["pi"]);
    rig.reg.remove("pi");
    await flush();
    expect(pi.last.aborted).toBe(true);
    expect(rig.log.get("pi")).toEqual([]);
    expect(rig.watchers.presence()).toEqual([]);
    await rig.clock.advance(120_000);
    expect(pi.conns.length).toBe(1);
  });

  test("remove calls onRemoved, for a host that was online and for one that never was", async () => {
    const removed: string[] = [];
    const watched = setup([], { onRemoved: (host) => removed.push(host) });
    const pi = new FakeNode(watched.clock);
    watched.reg.add("pi", pi.client);
    await flush();
    pi.last.snapshot();
    await flush();
    watched.reg.add("nas", new FakeNode(watched.clock).client);
    watched.reg.remove("pi");
    watched.reg.remove("nas");
    await flush();
    expect(removed).toEqual(["pi", "nas"]);
  });

  test("the host local gets no watcher", async () => {
    const rig = setup(["local", "nas"]);
    await flush();
    expect(rig.nodes.local.conns.length + rig.nodes.local.opens.length).toBe(0);
    expect(rig.nodes.nas.conns.length).toBe(1);
  });

  test("stop ends every watcher and stops listening to the registry", async () => {
    const rig = setup(["nas", "pi"]);
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.pi.last.snapshot();
    await flush();
    rig.watchers.stop();
    await flush();
    expect(rig.nodes.nas.last.aborted && rig.nodes.pi.last.aborted).toBe(true);
    expect(rig.reg.subs.size).toBe(0);
    await rig.clock.advance(120_000);
    expect(rig.nodes.nas.conns.length).toBe(1);
    expect(rig.nodes.pi.conns.length).toBe(1);
  });

  test("an error inside one watcher does not stop the others", async () => {
    const rig = setup(["bad", "nas"], {
      pre: (nodes) => {
        nodes.bad.client.stream = () => Promise.reject(new TypeError("not a HostError"));
      },
    });
    await rig.clock.advance(1_000);
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("step", { step: "installing" });
    await flush();
    expect(rig.statuses("nas")).toEqual(["online"]);
    expect(rig.statuses("bad")).toEqual(["error"]);
    await rig.clock.advance(60_000);
    expect(rig.statuses("bad")).toEqual(["error"]);
  });

  test("a throwing onStep does not end its own watcher", async () => {
    const rig = setup(["nas"], {
      onStep: () => {
        throw new Error("boom");
      },
    });
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("step", { step: "installing" });
    rig.nodes.nas.last.push("log", { line: "after", at: "t" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["after"]);
  });
});

describe("createNodeWatchers fix round 1", () => {
  test("a crash-looping node (snapshot, then close at once) gets waits that grow 1, 2, 5, 10, 30", async () => {
    const rig = setup(["nas"], { random: () => 0 });
    const t0 = rig.clock.nowMs;
    let handled = 0;

    for (let sec = 0; sec < 130; sec++) {
      await flush();

      if (rig.nodes.nas.conns.length > handled) {
        handled = rig.nodes.nas.conns.length;
        rig.nodes.nas.last.snapshot();
        rig.nodes.nas.last.close();
      }

      await rig.clock.advance(1_000);
    }

    expect(rig.nodes.nas.opens.slice(0, 7).map((time) => (time - t0) / 1000)).toEqual([0, 1, 3, 8, 18, 48, 78]);
  });

  test("the abort listener is removed when a retry wait ends first", async () => {
    const adds = new Map<object, Set<unknown>>();
    type Listen = (this: object, type: string, fn: unknown, opt: unknown) => void;
    const proto = AbortSignal.prototype;
    const origAdd = Reflect.get(proto, "addEventListener") as Listen;
    const origRemove = Reflect.get(proto, "removeEventListener") as Listen;

    Reflect.set(proto, "addEventListener", function (this: object, type: string, fn: unknown, opt: unknown) {
      if (type === "abort") {
        const listeners = adds.get(this) ?? new Set<unknown>();
        adds.set(this, listeners);
        listeners.add(fn);
      }

      origAdd.call(this, type, fn, opt);
    });

    Reflect.set(proto, "removeEventListener", function (this: object, type: string, fn: unknown, opt: unknown) {
      if (type === "abort") adds.get(this)?.delete(fn);
      origRemove.call(this, type, fn, opt);
    });

    try {
      const rig = setup(["nas"], {
        pre: (nodes) =>
          nodes.nas.failures.push(...Array.from({ length: 40 }, () => new HostError("nas", "unreachable"))),
      });
      await rig.clock.advance(600_000);
      expect(rig.nodes.nas.opens.length).toBeGreaterThan(15);
      const most = Math.max(0, ...[...adds.values()].map((listeners) => listeners.size));
      expect(most).toBeLessThanOrEqual(3);
      rig.watchers.stop();
    } finally {
      Reflect.set(proto, "addEventListener", origAdd);
      Reflect.set(proto, "removeEventListener", origRemove);
    }
  });

  test("events that are buffered behind a remove do not reach the log or onStep", async () => {
    const calls: string[] = [];
    const rig = setup(["nas"], {
      onStep: (_host, event) => {
        calls.push(event.step);
        if (event.step === "downloading") rig.reg.remove("nas");
      },
    });
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "a", at: "t1" });
    conn.push("step", { step: "downloading" });
    conn.push("log", { line: "b", at: "t2" });
    conn.push("step", { step: "installing" });
    await flush();
    expect(calls).toEqual(["downloading"]);
    expect(rig.log.get("nas")).toEqual([]);
  });

  test("in the restart window every connect failure but certificate and credentials stays restarting", async () => {
    const rig = setup(["nas"]);
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("step", { step: "restarting" });
    rig.nodes.nas.last.close();
    await flush();
    for (let attempt = 0; attempt < 10; attempt++)
      rig.nodes.nas.failures.push(new HostError("nas", attempt % 2 ? "unreachable" : "bad response"));
    await rig.clock.advance(20_000);
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    rig.nodes.nas.failures.length = 0;
    rig.nodes.nas.failures.push(new HostError("nas", "certificate mismatch"));
    await rig.clock.advance(40_000);
    expect(rig.statuses()).toEqual(["online", "restarting", "error"]);
  });

  test("a snapshot with a different update start clears the lines of the host", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    conn.snapshot("1", { step: "installing", startedAt: "A" });
    conn.push("log", { line: "old", at: "t1" });
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot("1", { step: "installing", startedAt: "B" });
    conn.push("log", { line: "new", at: "t2" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["new"]);
    // the same start again keeps the lines
    conn.close();
    await flush();
    await rig.clock.advance(5_000);
    rig.nodes.nas.last.snapshot("1", { step: "installing", startedAt: "B" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["new"]);
  });

  test("a live downloading step does not make the next snapshot clear the lines", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    conn.snapshot("1", { step: "installing", startedAt: "A" });
    conn.push("step", { step: "downloading" });
    conn.push("log", { line: "x", at: "t1" });
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot("1", { step: "downloading", startedAt: "B" });
    conn.push("log", { line: "x", at: "t1" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["x"]);
  });

  test("a crashed watcher publishes error once, waits 30 seconds and starts again", async () => {
    const clock = new Clock();
    const reg = fakeRegistry();
    const node = new FakeNode(clock);
    reg.add("nas", node.client);
    const realGet = reg.get;
    let boom = 1;

    reg.get = (id: string) => {
      if (boom-- > 0) throw new Error("registry exploded");
      return realGet(id);
    };

    const presence: Presence[] = [];
    createNodeWatchers({
      registry: reg,
      log: new UpdateLog(),
      onPresence: (item) => presence.push(item),
      onStep: () => {},
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
    });
    await flush();
    expect(presence.map((item) => [item.status, item.reason])).toEqual([["error", "bad response"]]);
    await clock.advance(29_000);
    expect(node.conns.length).toBe(0);
    await clock.advance(2_000);
    expect(node.conns.length).toBe(1);
    node.last.snapshot();
    await flush();
    expect(presence.map((item) => item.status)).toEqual(["error", "online"]);
  });

  test("bad payloads are ignored", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: 5, at: "t" });
    conn.push("log", null);
    conn.queue.push({ event: "log", data: "{nope" });
    conn.push("step", { step: "exploding" });
    conn.push("step", { step: 3 });
    conn.push("step", { step: "verifying", to: 7 });
    conn.push("log", { line: "ok", at: "2026-11-10T09:59:00.000Z" });
    await flush();
    expect(rig.log.get("nas")).toEqual([{ line: "ok", at: "2026-11-10T09:59:00.000Z" }]);
    expect(rig.steps).toEqual([["nas", { step: "verifying" }]]);
    expect(rig.statuses()).toEqual(["online"]);
  });

  test("the node's own time is kept for a line", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("log", { line: "a", at: "2026-01-01T00:00:00.000Z" });
    await flush();
    expect(rig.log.get("nas")).toEqual([{ line: "a", at: "2026-01-01T00:00:00.000Z" }]);
  });

  test("a stream() that hangs until the abort is dropped at 45 seconds with reason timeout", async () => {
    const rig = setup(["nas"], {
      pre: (nodes) => {
        nodes.nas.client.stream = (_path, options) =>
          new Promise((resolve) => {
            defined(options?.signal).addEventListener(
              "abort",
              () => {
                resolve(asyncItems<SseEvent>([]));
              },
              { once: true },
            );
          });
      },
    });
    await rig.clock.advance(44_000);
    expect(rig.statuses()).toEqual([]);
    await rig.clock.advance(2_000);
    expect(rig.presence[0]).toMatchObject({ status: "offline", reason: "timeout" });
  });

  test("stop clears the presence", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    await flush();
    expect(rig.watchers.presence().length).toBe(1);
    rig.watchers.stop();
    expect(rig.watchers.presence()).toEqual([]);
  });

  test("endRestarting turns restarting into offline at once and only then", async () => {
    const rig = setup();
    await flush();
    rig.watchers.endRestarting("nas"); // not restarting: nothing
    rig.nodes.nas.last.snapshot();
    await flush();
    rig.watchers.endRestarting("nas"); // online: nothing
    expect(rig.statuses()).toEqual(["online"]);
    rig.nodes.nas.last.push("step", { step: "restarting" });
    rig.nodes.nas.last.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    rig.watchers.endRestarting("nas");
    expect(rig.statuses()).toEqual(["online", "restarting", "offline"]);
    // later failures do not bring restarting back
    rig.nodes.nas.failures.push(new HostError("nas", "unreachable"), new HostError("nas", "unreachable"));
    await rig.clock.advance(10_000);
    expect(rig.statuses().slice(-1)).toEqual(["offline"]);
    expect(rig.statuses()).not.toContain("error");
    expect(rig.statuses().filter((status) => status === "restarting").length).toBe(1);
    rig.watchers.endRestarting("pi"); // unknown host: nothing
  });

  test("endRestarting after a bad response drop gives offline without a reason", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("step", { step: "restarting" });
    await flush();
    conn.fail(new HostError("nas", "bad response"));
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    rig.watchers.endRestarting("nas");
    expect(rig.statuses()).toEqual(["online", "restarting", "offline"]);
    expect(rig.watchers.presence()[0].reason).toBeUndefined();
    rig.nodes.nas.failures.push(new HostError("nas", "bad response"));
    await rig.clock.advance(5_000);
    expect(rig.statuses().filter((status) => status === "restarting").length).toBe(1);
  });

  test("step names that are inherited object keys are ignored", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot("1", { step: "toString" });
    conn.push("step", { step: "toString" });
    conn.push("step", { step: "__proto__" });
    conn.push("step", { step: "constructor" });
    conn.push("step", { step: "installing" });
    await flush();
    expect(rig.steps).toEqual([["nas", { step: "installing" }]]);
    conn.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "offline"]);
  });

  test("a connect that hangs and began before the deadline still gives offline at 90 seconds", async () => {
    const rig = setup();
    await flush();
    const conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("step", { step: "restarting" });
    await flush();
    conn.close();
    await flush();
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    const node = rig.nodes.nas;

    node.client.stream = (_path, options) => {
      node.opens.push(rig.clock.nowMs);
      if (rig.clock.nowMs - node.opens[0] < 70_000) return Promise.reject(new HostError("nas", "unreachable"));
      return new Promise((resolve) => {
        defined(options?.signal).addEventListener(
          "abort",
          () => {
            resolve(asyncItems<SseEvent>([]));
          },
          { once: true },
        );
      });
    };

    await rig.clock.advance(89_000);
    expect(node.opens[node.opens.length - 1] - node.opens[0]).toBeGreaterThanOrEqual(70_000); // the hanging attempt is running
    expect(rig.statuses()).toEqual(["online", "restarting"]);
    await rig.clock.advance(1_500);
    expect(rig.statuses()).toEqual(["online", "restarting", "offline"]);
    expect(rig.watchers.presence()[0].reason).toBe("unreachable");
  });
});

describe("presenceLogger", () => {
  type Level = "log" | "warn" | "error";
  test("a stream that fails 5 times in a row logs once; a change of status or reason logs again; a version change does not", async () => {
    const { presenceLogger } = await import("../../src/hubmain");
    const lines: string[] = [];
    const rig = setup(["nas"], {
      pre: (nodes) => {
        for (let attempt = 0; attempt < 5; attempt++) nodes.nas.failures.push(new HostError("nas", "unreachable"));
      },
    });
    const log = presenceLogger((line) => lines.push(line));
    await flush();
    await rig.clock.advance(47_000);
    expect(rig.nodes.nas.opens.length).toBe(5);
    for (const item of rig.presence) log(item);
    // Repeats from the watcher itself, as a hub could see them if the watcher published twice.
    log({ host: "nas", status: "offline", reason: "unreachable", at: "t" });
    expect(lines).toEqual(["host nas: offline (unreachable)"]);
    log({ host: "nas", status: "offline", reason: "timeout", at: "t" });
    log({ host: "nas", status: "online", version: "1", at: "t" });
    log({ host: "nas", status: "online", version: "2", at: "t" });
    expect(lines).toEqual(["host nas: offline (unreachable)", "host nas: offline (timeout)", "host nas: online"]);
  });

  test("each status logs at its own level, with the same line text", async () => {
    const { presenceLogger } = await import("../../src/hubmain");
    const out: [string, Level][] = [];
    const log = presenceLogger((line, level) => out.push([line, level]));
    log({ host: "nas", status: "online", at: "t" });
    log({ host: "nas", status: "restarting", at: "t" });
    log({ host: "nas", status: "offline", reason: "unreachable", at: "t" });
    log({ host: "nas", status: "error", reason: "boom", at: "t" });
    expect(out).toEqual([
      ["host nas: online", "log"],
      ["host nas: restarting", "log"],
      ["host nas: offline (unreachable)", "warn"],
      ["host nas: error (boom)", "error"],
    ]);
  });

  test("5 identical failures log once at warn; a status change logs again at the new level", async () => {
    const { presenceLogger } = await import("../../src/hubmain");
    const out: [string, Level][] = [];
    const log = presenceLogger((line, level) => out.push([line, level]));
    for (let attempt = 0; attempt < 5; attempt++)
      log({ host: "nas", status: "offline", reason: "unreachable", at: "t" });
    expect(out).toEqual([["host nas: offline (unreachable)", "warn"]]);
    log({ host: "nas", status: "online", at: "t" });
    expect(out.at(-1)).toEqual(["host nas: online", "log"]);
    expect(out.length).toBe(2);
  });
});

describe("createNodeWatchers sessions", () => {
  const payload = {
    scannedAt: "2026-11-20T10:00:00.000Z",
    available: true,
    sessions: [] as SessionsPayload["sessions"],
  };

  test("the sessions field of a snapshot goes to onSessions", async () => {
    const order: string[] = [];
    const rig = setup(["nas"], { onSessions: () => order.push("sessions") });
    await flush();
    rig.nodes.nas.last.push("snapshot", { version: "1", update: null, sessions: payload });
    await flush();
    expect(rig.sessions).toEqual([["nas", payload]]);
    expect(rig.statuses()).toEqual(["online"]);
    expect(order).toEqual(["sessions"]);
  });

  test("a snapshot with sessions null calls nothing", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.push("snapshot", { version: "1", update: null, sessions: null });
    await flush();
    expect(rig.sessions).toEqual([]);
    expect(rig.statuses()).toEqual(["online"]);
  });

  test("a sessions event goes to onSessions", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("sessions", payload);
    await flush();
    expect(rig.sessions).toEqual([["nas", payload]]);
  });

  test("a sessions event with truncated true goes to onSessions with the flag", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("sessions", { ...payload, truncated: true });
    rig.nodes.nas.last.push("sessions", { ...payload, truncated: "yes" });
    await flush();
    expect(rig.sessions).toEqual([["nas", { ...payload, truncated: true }]]);
  });

  test("a sessions event with a bad shape is ignored and the stream stays up", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("sessions", { scannedAt: "x", available: true });
    rig.nodes.nas.last.push("sessions", { scannedAt: "x", available: "yes", sessions: [] });
    rig.nodes.nas.last.push("sessions", { available: true, sessions: [] });
    rig.nodes.nas.last.push("sessions", payload);
    await flush();
    expect(rig.sessions).toEqual([["nas", payload]]);
    expect(rig.statuses()).toEqual(["online"]);
  });

  test("a throwing onSessions does not end the watcher", async () => {
    const rig = setup(["nas"], {
      onSessions: () => {
        throw new Error("boom");
      },
    });
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("sessions", payload);
    rig.nodes.nas.last.push("sessions", payload);
    await flush();
    expect(rig.sessions.length).toBe(2);
    expect(rig.statuses()).toEqual(["online"]);
  });
});

describe("createNodeWatchers instances", () => {
  const list = { scannedAt: "2026-01-01T00:00:00.000Z", instances: [] };

  const rigWith = () => {
    const got: unknown[] = [];
    const rig = setup(["nas"], { onInstances: (_host, payload) => void got.push(payload) });
    return { rig, got };
  };

  test("a snapshot list and an instances event go to onInstances", async () => {
    const { rig, got } = rigWith();
    await flush();
    rig.nodes.nas.last.push("snapshot", { version: "1", update: null, instances: list });
    rig.nodes.nas.last.push("instances", list);
    await flush();
    expect(got).toEqual([list, list]);
  });

  test("a snapshot with instances null calls nothing", async () => {
    const { rig, got } = rigWith();
    await flush();
    rig.nodes.nas.last.push("snapshot", { version: "1", update: null, instances: null });
    await flush();
    expect(got).toEqual([]);
  });

  test("a snapshot of an older node gives undefined", async () => {
    const { rig, got } = rigWith();
    await flush();
    rig.nodes.nas.last.push("snapshot", { version: "1", update: null });
    await flush();
    expect(got).toEqual([undefined]);
  });
});

describe("createNodeWatchers replay memory and unknown events", () => {
  test("two identical lines that the node replays are each matched once, a third is new", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "same", at: "t1" });
    conn.push("log", { line: "same", at: "t1" });
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot();
    conn.push("log", { line: "same", at: "t1" });
    conn.push("log", { line: "same", at: "t1" });
    conn.push("log", { line: "same", at: "t1" });
    await flush();
    expect(rig.log.get("nas").map((entry) => entry.line)).toEqual(["same", "same", "same"]);
  });

  test("the hub remembers 200 lines for the replay match, so the oldest one is added again", async () => {
    const rig = setup();
    await flush();
    let conn = rig.nodes.nas.last;
    conn.snapshot();
    for (let index = 0; index < 201; index++) conn.push("log", { line: `line ${index}`, at: "t" });
    await flush();
    expect(rig.log.get("nas").at(-1)?.line).toBe("line 200");
    conn.close();
    await flush();
    await rig.clock.advance(1_000);
    conn = rig.nodes.nas.last;
    conn.snapshot();
    for (let index = 0; index < 201; index++) conn.push("log", { line: `line ${index}`, at: "t" });
    await flush();
    expect(rig.log.get("nas").at(-1)?.line).toBe("line 0");
  });

  test("an unknown event and an instances event with a bad shape are ignored and the stream stays up", async () => {
    const got: unknown[] = [];
    const rig = setup(["nas"], { onInstances: (_host, payload) => void got.push(payload) });
    await flush();
    const conn = rig.nodes.nas.last;
    conn.push("snapshot", { version: "1", update: null, instances: null });
    conn.push("whatever", { value: 1 });
    conn.push("instances", { scannedAt: 5, instances: [] });
    conn.push("instances", null);
    conn.push("ssh.thing", null);
    await flush();
    expect(got).toEqual([]);
    expect(rig.statuses()).toEqual(["online"]);
    expect(rig.nodes.nas.conns.length).toBe(1);
  });

  test("a snapshot clears the restart window, so a later drop starts a new 90 second window", async () => {
    const rig = setup();
    await flush();
    rig.nodes.nas.last.snapshot();
    rig.nodes.nas.last.push("step", { step: "restarting" });
    rig.nodes.nas.last.close();
    await flush();
    await rig.clock.advance(60_000);
    rig.nodes.nas.last.snapshot("1.0.0", { step: "restarting" });
    await flush();
    rig.nodes.nas.last.close();
    await flush();
    await rig.clock.advance(80_000);
    expect(rig.statuses()).toEqual(["online", "restarting", "online", "restarting"]);
    await rig.clock.advance(20_000);
    expect(rig.statuses().at(-1)).toBe("offline");
  });
});
