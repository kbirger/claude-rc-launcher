import { expect, test } from "bun:test";
import type { HubTopics } from "../../src/hosts/hubTopics";
import { InstancesStore } from "../../src/instances/InstancesStore";
import type { InstanceStoreChange } from "../../src/instances/InstancesStore";
import { MessageBus } from "../../src/shared/MessageBus";
import type { Presence } from "../../src/shared/presence";

const inst = { id: "a", path: "/p", name: "n", state: "active", startedAt: null };
const list = { scannedAt: "2026-01-01T00:00:00.000Z", instances: [inst] };

function setup() {
  const presence: Presence[] = [];
  const hosts = new Map([["pi", { host: { id: "pi", name: "Pi" } }]]);

  const bus = new MessageBus<HubTopics>();
  const store = new InstancesStore({
    localName: "hub",
    registry: {
      list: () => [...hosts.values()],
      get: (id) => hosts.get(id),
    },
    presence: { list: () => presence },
    bus,
  });
  const changes: InstanceStoreChange[] = [];
  bus.subscribe("instances.change", (change) => changes.push(change));
  const part = () => store.answer().hosts.find((item) => item.host.id === "pi");

  const setPresence = (status: Presence["status"]) => {
    const item = { host: "pi", status, at: "t" };
    presence.splice(0, 1, item);
    bus.publish("host.presence", item);
  };

  const remove = () => {
    hosts.delete("pi");
    bus.publish("hosts.changed", { type: "removed", id: "pi" });
  };

  return { store, changes, part, setPresence, remove };
}

test("no list yet is loading, and a list is ok", () => {
  const rig = setup();
  expect(rig.part()?.host.status).toBe("loading");
  rig.store.set("pi", list);
  expect(rig.part()).toEqual({
    host: { id: "pi", name: "Pi", status: "ok", scannedAt: list.scannedAt },
    instances: [inst],
  });
  expect(rig.changes.at(-1)?.type).toBe("host");
});

test("an old node is unsupported", () => {
  const rig = setup();
  rig.store.set("pi", undefined);
  expect(rig.part()).toEqual({ host: { id: "pi", name: "Pi", status: "unsupported" }, instances: [] });
});

test("an offline node has no instances, and its next list is used when it returns", () => {
  const rig = setup();
  rig.store.set("pi", list);
  rig.setPresence("offline");
  expect(rig.part()?.host.status).toBe("offline");
  expect(rig.part()?.instances).toEqual([]);
  rig.setPresence("online");
  expect(rig.part()?.instances).toEqual([inst]);
});

test("a removed host is dropped", () => {
  const rig = setup();
  rig.store.set("pi", list);
  rig.remove();
  expect(rig.part()).toBeUndefined();
  expect(rig.changes.at(-1)?.type).toBe("reset");
});
