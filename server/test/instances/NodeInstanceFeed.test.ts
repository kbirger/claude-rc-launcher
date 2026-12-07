import { expect, test } from "bun:test";
import type { Instances } from "../../src/instances/types";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { newNodeBus, onNodeEvent } from "../nodebus";
import { testNodeFeed } from "../wiring";

const instances = {
  list: () => Promise.resolve([]),
  memory: () => Promise.resolve(new Map()),
} as unknown as Instances;
const background = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

test("the feed sends the list to the events of the node, and a beat makes it watched until stop", async () => {
  const timers = fakeTimers();
  const bus = newNodeBus();
  const events: { type: string }[] = [];
  onNodeEvent(bus, (event) => events.push(event));
  let reads = 0;
  const counted = { ...instances, list: () => (reads++, Promise.resolve([])) } as Instances;
  const feed = testNodeFeed({ instances: counted, background, events: bus, scheduler: new TimersScheduler(timers) });
  feed.start();
  await Bun.sleep(10);
  expect(events.map((event) => event.type)).toEqual(["instances"]);
  // The beat goes on the node bus. Watching starts with a full scan at once.
  feed.beat();
  await Bun.sleep(10);
  expect(events.map((event) => event.type)).toEqual(["instances", "instances.watch"]);
  expect(reads).toBe(2);
  feed.stop();
  // After stop, a beat and the poll times read nothing, and no timer is left.
  bus.publish("instances.watch", {});
  await timers.advance(600_000);
  expect(reads).toBe(2);
  expect(timers.pending()).toBe(0);
});

test("the feed reads no instance before start()", async () => {
  let reads = 0;
  const counted = { ...instances, list: () => (reads++, Promise.resolve([])) } as Instances;
  const feed = testNodeFeed({ instances: counted, background, events: newNodeBus() });

  await Bun.sleep(10);
  expect(reads).toBe(0);
  feed.start();
  await Bun.sleep(10);
  expect(reads).toBeGreaterThan(0);
  feed.stop();
});
