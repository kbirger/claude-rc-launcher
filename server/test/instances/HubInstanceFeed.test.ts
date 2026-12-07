import { NEVER } from "rxjs";
import type { Observable } from "rxjs";
import { expect, test } from "bun:test";
import type { HubTopics } from "../../src/hosts/hubTopics";
import type { Instances } from "../../src/instances/types";
import { MessageBus } from "../../src/shared/MessageBus";
import type { SseMessage } from "../../src/shared/SseEdge";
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
    registry: { list: () => [remote], get: () => remote },
    presence: { list: () => [{ host: "pi", status: "online", at: "t" }] },
    instances,
    background: { find: () => Promise.resolve(new Map()) },
  });
  feed.start();
  await Bun.sleep(10);
  expect(feed.store.answer().hosts[0].host.status).toBe("ok");
  const viewer = (NEVER as Observable<SseMessage>).pipe(feed.viewers.watched).subscribe();
  expect(calls).toEqual(["/api/instance-watch"]);
  viewer.unsubscribe();
  feed.stop();
});

test("the feed reads no instance before start()", async () => {
  let reads = 0;
  const counted = { ...instances, list: () => (reads++, Promise.resolve([])) } as Instances;
  const feed = testHubFeed({
    localName: "hub",
    registry: { list: () => [], get: () => undefined },
    presence: { list: () => [] },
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

test("listen: a node.instances message sets the list of that host, until the listen ends", () => {
  const feed = testHubFeed({
    localName: "hub",
    registry: { list: () => [remote], get: () => remote },
    presence: { list: () => [{ host: "pi", status: "online", at: "t" }] },
    instances,
    background: { find: () => Promise.resolve(new Map()) },
  });
  const bus = new MessageBus<HubTopics>();
  const off = feed.listen(bus);
  const piOf = () => feed.store.answer().hosts.find((part) => part.host.id === "pi")?.host;

  bus.publish("node.instances", { host: "pi", value: { scannedAt: "2026-12-06T00:00:00.000Z", instances: [] } });
  expect(piOf()?.scannedAt).toBe("2026-12-06T00:00:00.000Z");
  off();
  bus.publish("node.instances", { host: "pi", value: { scannedAt: "2026-12-06T00:01:00.000Z", instances: [] } });

  expect(piOf()?.scannedAt).toBe("2026-12-06T00:00:00.000Z");
  feed.stop();
});
