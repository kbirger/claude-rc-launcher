import { expect, test } from "bun:test";
import type { Instances } from "../../src/instances/types";
import { testNodeFeed } from "../wiring";

const instances = {
  list: () => Promise.resolve([]),
  memory: () => Promise.resolve(new Map()),
} as unknown as Instances;
const background = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

test("the feed sends the list to the events of the node, and a beat makes it watched until stop", async () => {
  const events: { type: string }[] = [];
  const active: boolean[] = [];
  const feed = testNodeFeed({
    instances,
    background,
    events: { publish: (name) => void events.push({ type: name }) },
    source: { start: () => {}, stop: () => {}, setActive: (value) => void active.push(value) },
  });
  feed.start();
  await Bun.sleep(10);
  expect(events.map((event) => event.type)).toEqual(["instances"]);
  feed.beat();
  feed.stop();
  expect(active).toEqual([true, false]);
});

test("the feed reads no instance before start()", async () => {
  let reads = 0;
  const counted = { ...instances, list: () => (reads++, Promise.resolve([])) } as Instances;
  const feed = testNodeFeed({ instances: counted, background, events: { publish: () => {} } });

  await Bun.sleep(10);
  expect(reads).toBe(0);
  feed.start();
  await Bun.sleep(10);
  expect(reads).toBeGreaterThan(0);
  feed.stop();
});
