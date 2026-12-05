import { expect, test } from "bun:test";
import type { Instances } from "../../src/instances/types";
import { testHubFeed } from "../wiring";

const instances = {
  list: () => Promise.resolve([]),
  memory: () => Promise.resolve(new Map()),
} as unknown as Instances;
const calls: string[] = [];
const remote = {
  host: { id: "pi", name: "Pi" },
  client: { call: (_method: string, path: string) => (calls.push(path), Promise.resolve()) },
};

test("the hub feed stores its own list, and a viewer starts the heartbeat of the nodes", async () => {
  const feed = testHubFeed({
    localName: "hub",
    registry: { list: () => [remote], get: () => remote, onChange: () => () => {} },
    presence: { list: () => [{ host: "pi", status: "online", at: "t" }], onChange: () => () => {} },
    instances,
    background: { find: () => Promise.resolve(new Map()) },
  });
  feed.start();
  await Bun.sleep(10);
  expect(feed.store.answer().hosts[0].host.status).toBe("ok");
  feed.viewers.opened();
  expect(calls).toEqual(["/api/instance-watch"]);
  feed.stop();
});

test("the feed reads no instance before start()", async () => {
  let reads = 0;
  const counted = { ...instances, list: () => (reads++, Promise.resolve([])) } as Instances;
  const feed = testHubFeed({
    localName: "hub",
    registry: { list: () => [], get: () => undefined, onChange: () => () => {} },
    presence: { list: () => [], onChange: () => () => {} },
    instances: counted,
    background: { find: () => Promise.resolve(new Map()) },
  });

  await Bun.sleep(10);
  expect(reads).toBe(0);
  feed.start();
  await Bun.sleep(10);
  expect(reads).toBeGreaterThan(0);
  feed.stop();
});
