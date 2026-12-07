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
    // The beat armed the watch window and the live polls of the session index.
    expect(timers.pending()).toBeGreaterThan(0);

    parts.lifecycle.stop();
    // A scan that still runs could arm a timer after the stop.
    await Bun.sleep(20);

    expect(timers.pending()).toBe(0);
  } finally {
    await reader.cancel();
  }
});
