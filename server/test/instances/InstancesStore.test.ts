import { expect, test } from "bun:test";
import { InstancesStore } from "../../src/instances/InstancesStore";
import type { InstanceStoreChange } from "../../src/instances/InstancesStore";
import type { Presence } from "../../src/shared/presence";

const inst = { id: "a", path: "/p", name: "n", state: "active", startedAt: null };
const list = { scannedAt: "2026-01-01T00:00:00.000Z", instances: [inst] };

function setup() {
  const presence: Presence[] = [];
  const hosts = new Map([["pi", { host: { id: "pi", name: "Pi" } }]]);
  let onPresence = (_item: Presence) => {};
  let onRegistry = (_change: { type: "removed"; id: string }) => {};
  const store = new InstancesStore({
    localName: "hub",
    registry: {
      list: () => [...hosts.values()],
      get: (id) => hosts.get(id),
      onChange: (fn) => ((onRegistry = fn), () => {}),
    },
    presence: { list: () => presence, onChange: (fn) => ((onPresence = fn), () => {}) },
  });
  const changes: InstanceStoreChange[] = [];
  store.subscribe((change) => changes.push(change));
  const part = () => store.answer().hosts.find((item) => item.host.id === "pi");
  const setPresence = (status: Presence["status"]) => {
    const item = { host: "pi", status, at: "t" };
    presence.splice(0, 1, item);
    onPresence(item);
  };
  const remove = () => {
    hosts.delete("pi");
    onRegistry({ type: "removed", id: "pi" });
  };
  return { store, changes, part, setPresence, remove };
}

test("no list yet is loading, and a list is ok", () => {
  const t = setup();
  expect(t.part()?.host.status).toBe("loading");
  t.store.set("pi", list);
  expect(t.part()).toEqual({ host: { id: "pi", name: "Pi", status: "ok", scannedAt: list.scannedAt }, instances: [inst] });
  expect(t.changes.at(-1)?.type).toBe("host");
});

test("an old node is unsupported", () => {
  const t = setup();
  t.store.set("pi", undefined);
  expect(t.part()).toEqual({ host: { id: "pi", name: "Pi", status: "unsupported" }, instances: [] });
});

test("an offline node has no instances, and its next list is used when it returns", () => {
  const t = setup();
  t.store.set("pi", list);
  t.setPresence("offline");
  expect(t.part()?.host.status).toBe("offline");
  expect(t.part()?.instances).toEqual([]);
  t.setPresence("online");
  expect(t.part()?.instances).toEqual([inst]);
});

test("a removed host is dropped", () => {
  const t = setup();
  t.store.set("pi", list);
  t.remove();
  expect(t.part()).toBeUndefined();
  expect(t.changes.at(-1)?.type).toBe("reset");
});
