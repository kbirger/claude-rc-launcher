import { expect, spyOn, test } from "bun:test";
import type { Config } from "../../src/config/parse";
import { assembleNode } from "../../src/dependency-injection/node";
import { NodeStreamState } from "../../src/hosts/NodeStreamState";
import type { Instances } from "../../src/instances/types";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { newNodeBus } from "../nodebus";
import { defined } from "../support";
import { testNodeInput } from "../wiring";

test("assembleNode starts nothing", async () => {
  let reads = 0;
  // With `claudeHome`, a started session index reads the list and arms its timers.
  const instances = {
    list: () => (reads++, Promise.resolve([])),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
  } as Partial<Instances> as Instances;
  const timeout = spyOn(globalThis, "setTimeout");
  const interval = spyOn(globalThis, "setInterval");

  try {
    const { loaded, replace } = testNodeInput({
      cfg: { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config,
      instances,
      auth: async (_context, next) => next(),
      sshUsable: () => Promise.resolve(false),
      events: new NodeStreamState(newNodeBus()),
    });
    const parts = assembleNode(loaded, replace);

    expect(parts.instanceFeed).toBeDefined();
    expect(timeout).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
    interval.mockRestore();
  }

  await Bun.sleep(10);
  expect(reads).toBe(0);
});

test("a sessions heartbeat makes the session index of the node active", async () => {
  const timers = fakeTimers();
  let reads = 0;
  // Each full scan of the session index reads the instance list once.
  const instances = {
    list: () => (reads++, Promise.resolve([])),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
  } as Partial<Instances> as Instances;
  const { loaded, replace } = testNodeInput({
    cfg: { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config,
    instances,
    auth: async (_context, next) => next(),
    sshUsable: () => Promise.resolve(false),
    events: new NodeStreamState(newNodeBus()),
    pollScheduler: new TimersScheduler(timers, () => timers.now()),
    watchTimers: timers,
  });
  const parts = assembleNode(loaded, replace);
  await parts.lifecycle.start();

  try {
    // Let the scans of the start finish.
    await Bun.sleep(20);
    const polls = timers.pending();
    const scans = reads;

    const beat = await parts.app.request("/api/sessions/watch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(beat.status).toBe(204);
    await Bun.sleep(20);

    // The active index scans at once.
    expect(reads).toBe(scans + 1);
    // The watch window, the live poll and the active full scan replace the one passive full scan.
    expect(timers.pending()).toBe(polls + 2);

    // A passive index would wait 300 s. The active one scans again after 10 s.
    await timers.advance(10_000);
    await Bun.sleep(20);
    expect(reads).toBe(scans + 2);
  } finally {
    parts.lifecycle.stop();
  }
});

test("node stop() logs an SSH stop that fails and still closes the bus", async () => {
  const bus = newNodeBus();
  const ended: string[] = [];
  bus.all().subscribe({ complete: () => void ended.push("bus") });
  const errors = spyOn(console, "error").mockImplementation(() => {});

  try {
    const { loaded, replace } = testNodeInput({
      cfg: { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config,
      instances: { list: () => Promise.resolve([]) } as Partial<Instances> as Instances,
      auth: async (_context, next) => next(),
      sshUsable: () => Promise.resolve(false),
      events: new NodeStreamState(bus),
    });
    const parts = assembleNode(loaded, {
      ...replace,
      sshNode: { ...defined(replace.sshNode), stop: () => Promise.reject(new Error("boom")) },
    });
    await parts.lifecycle.start();

    parts.lifecycle.stop();
    await Bun.sleep(10);

    expect(errors.mock.calls.map((call) => String(call[0]))).toContain("ssh stop failed: boom");
    expect(ended).toEqual(["bus"]);
  } finally {
    errors.mockRestore();
  }
});

test("node stop() leaves no timer", async () => {
  const timers = fakeTimers();
  const instances = {
    list: () => Promise.resolve([]),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
  } as Partial<Instances> as Instances;
  const { loaded, replace } = testNodeInput({
    cfg: { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config,
    instances,
    auth: async (_context, next) => next(),
    sshUsable: () => Promise.resolve(false),
    events: new NodeStreamState(newNodeBus()),
    // One fake clock for every timer option of the node.
    pollScheduler: new TimersScheduler(timers, () => timers.now()),
    watchTimers: timers,
    streamTimers: timers,
  });
  const parts = assembleNode(loaded, replace);
  await parts.lifecycle.start();
  const polls = timers.pending();
  const stream = await parts.app.request("/api/events");
  const reader = defined(stream.body).getReader();

  try {
    // The snapshot has come, so the hub stream is subscribed, and its keepalive runs on the fake clock.
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: snapshot");
    expect(timers.pending()).toBe(polls + 1);
    const beat = await parts.app.request("/api/sessions/watch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(beat.status).toBe(204);
    // The beat armed the watch window and the two active polls of the session index, in place of its passive poll.
    expect(timers.pending()).toBe(polls + 1 + 2);

    parts.lifecycle.stop();
    // A scan that still runs could arm a timer after the stop.
    await Bun.sleep(20);

    expect(timers.pending()).toBe(0);
  } finally {
    await reader.cancel();
  }
});
