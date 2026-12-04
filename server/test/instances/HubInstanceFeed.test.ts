import { expect, test } from "bun:test";
import { HubInstanceFeed } from "../../src/instances/HubInstanceFeed";
import type { Instances } from "../../src/instances/types";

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
  const feed = new HubInstanceFeed({
    localName: "hub",
    registry: { list: () => [remote], get: () => remote, onChange: () => () => {} },
    presence: { list: () => [{ host: "pi", status: "online", at: "t" }], onChange: () => () => {} },
    instances,
    background: { find: () => Promise.resolve(new Map()) },
  });
  await Bun.sleep(10);
  expect(feed.store.answer().hosts[0].host.status).toBe("ok");
  feed.viewers.opened();
  expect(calls).toEqual(["/api/instance-watch"]);
  feed.stop();
});
