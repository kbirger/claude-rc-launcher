import { expect, test } from "bun:test";
import { NodeInstanceFeed } from "../../src/instances/NodeInstanceFeed";
import type { Instances } from "../../src/instances/types";

const instances = {
  list: () => Promise.resolve([]),
  memory: () => Promise.resolve(new Map()),
} as unknown as Instances;
const background = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

test("the feed sends the list to the events of the node, and a beat makes it watched until stop", async () => {
  const events: { type: string }[] = [];
  const active: boolean[] = [];
  const feed = new NodeInstanceFeed({
    instances,
    background,
    events: { emit: (event) => void events.push(event) },
    source: { start: () => {}, stop: () => {}, setActive: (value) => void active.push(value) },
  });
  await Bun.sleep(10);
  expect(events.map((event) => event.type)).toEqual(["instances"]);
  feed.beat();
  feed.stop();
  expect(active).toEqual([true, false]);
});
