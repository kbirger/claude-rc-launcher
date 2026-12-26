import { describe, expect, test } from "bun:test";
import type { HostEntry } from "../../src/hosts/HostRegistry";
import type { HubTopics } from "../../src/hosts/hubTopics";
import type { SessionRow, SessionsPayload } from "../../src/sessions/SessionIndex";
import { SessionsStore } from "../../src/sessions/SessionsStore";
import type { StoreChange } from "../../src/sessions/SessionsStore";
import { MessageBus } from "../../src/shared/MessageBus";
import type { Presence } from "../../src/shared/presence";
import { testHubBus } from "../hubbus";
import type { TestHubBus } from "../hubbus";

const row = (id: string): SessionRow => ({
  id,
  remoteControl: false,
  root: "/r",
  startedAt: "2026-01-01T00:00:00.000Z",
  lastActiveAt: "2026-01-01T00:00:00.000Z",
  instance: { id: "0123456789ab", name: "inst", path: "/p", state: "active" },
});
const list = (ids: string[], over: Partial<SessionsPayload> = {}): SessionsPayload => ({
  scannedAt: "2026-01-02T00:00:00.000Z",
  available: true,
  sessions: ids.map(row),
  ...over,
});

interface RegEvent {
  type: "added" | "removed" | "renamed";
  id: string;
}

function fakeRegistry(ids: string[], bus: TestHubBus) {
  const hosts = new Map(ids.map((id) => [id, { id, name: `name-${id}` }]));

  const notify = (change: RegEvent) => {
    bus.publish("hosts.changed", change);
  };

  const entry = (host: { id: string; name: string }) =>
    ({ host, client: {}, source: "config" }) as unknown as HostEntry;
  return {
    list: () => [...hosts.values()].map(entry),
    get: (id: string) => {
      const host = hosts.get(id);
      return host ? entry(host) : undefined;
    },
    add(id: string) {
      hosts.set(id, { id, name: `name-${id}` });
      notify({ type: "added", id });
    },
    remove(id: string) {
      hosts.delete(id);
      notify({ type: "removed", id });
    },
    rename(id: string, name: string) {
      hosts.set(id, { id, name });
      notify({ type: "renamed", id });
    },
  };
}

function fakePresence(bus: TestHubBus) {
  const map = new Map<string, Presence>();
  let listCalls = 0;
  return {
    list: () => (listCalls++, [...map.values()]),
    publish(host: string, status: Presence["status"], reason?: string) {
      const presence: Presence = { host, status, at: "2026-01-01T00:00:00.000Z", ...(reason ? { reason } : {}) };
      map.set(host, presence);
      bus.publish("host.presence", presence);
    },
    get listCalls() {
      return listCalls;
    },
  };
}

function build(ids: string[] = ["nas"]) {
  const bus = testHubBus();
  const registry = fakeRegistry(ids, bus);
  const presence = fakePresence(bus);
  const store = new SessionsStore({ localName: "the-hub", registry, presence, bus });
  const changes: StoreChange[] = [];
  bus.subscribe("sessions.change", (change) => changes.push(change));
  return { bus, registry, presence, store, changes };
}

const hostOf = (store: SessionsStore, id: string) => store.answer().hosts.find((host) => host.id === id);
const rowsOf = (store: SessionsStore, id: string) =>
  store.answer().sessions.filter((session) => session.host.id === id);

describe("SessionsStore", () => {
  test("a hub without sessions has no part for local, and drops a list for it", () => {
    const bus = testHubBus();
    const registry = fakeRegistry(["nas"], bus);
    const store = new SessionsStore({ localName: undefined, registry, presence: fakePresence(bus), bus });
    const changes: StoreChange[] = [];
    bus.subscribe("sessions.change", (change) => changes.push(change));
    store.set("local", list(["a"]));
    expect(store.answer().hosts.map((host) => host.id)).toEqual(["nas"]);
    expect(store.answer().sessions).toEqual([]);
    expect(changes).toEqual([]);
  });

  test("a host with no list and presence online is loading", () => {
    const { store, presence } = build();
    presence.publish("nas", "online");
    expect(hostOf(store, "nas")).toEqual({ id: "nas", name: "name-nas", status: "loading" });
    expect(rowsOf(store, "nas")).toEqual([]);
  });

  test("a host with a list and presence online is ok with its rows, the host field and scannedAt", () => {
    const { store, presence } = build();
    presence.publish("nas", "online");
    store.set("nas", list(["a", "b"]));
    expect(hostOf(store, "nas")).toEqual({
      id: "nas",
      name: "name-nas",
      status: "ok",
      scannedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(rowsOf(store, "nas")).toEqual([
      { ...row("a"), host: { id: "nas", name: "name-nas" } },
      { ...row("b"), host: { id: "nas", name: "name-nas" } },
    ]);
  });

  test("available false gives unavailable with no rows", () => {
    const { store, presence } = build();
    presence.publish("nas", "online");
    store.set("nas", list(["a"], { available: false }));
    expect(hostOf(store, "nas")).toEqual({ id: "nas", name: "name-nas", status: "unavailable" });
    expect(rowsOf(store, "nas")).toEqual([]);
    expect(store.available("nas")).toBe(false);
    store.set("nas", list(["a"]));
    expect(store.available("nas")).toBe(true);
    expect(store.available("other")).toBe(true);
  });

  test("presence offline or restarting gives offline with the reason, error gives error, both with no rows", () => {
    const { store, presence } = build(["a", "b", "c"]);
    for (const id of ["a", "b", "c"]) store.set(id, list(["x"]));
    presence.publish("a", "offline", "unreachable");
    presence.publish("b", "restarting");
    presence.publish("c", "error", "bad certificate");
    expect(store.answer()).toEqual({
      sessions: [],
      hosts: [
        { id: "local", name: "the-hub", status: "loading" },
        { id: "a", name: "name-a", status: "offline", error: "unreachable" },
        { id: "b", name: "name-b", status: "offline", error: "restarting" },
        { id: "c", name: "name-c", status: "error", error: "bad certificate" },
      ],
    });
  });

  test("a host with no presence entry and no list is loading", () => {
    const { store } = build();
    expect(hostOf(store, "nas")).toEqual({ id: "nas", name: "name-nas", status: "loading" });
    store.set("nas", list(["a"]));
    expect(hostOf(store, "nas")?.status).toBe("ok");
  });

  test("a node that goes offline and comes back shows its old list again", () => {
    const { store, presence } = build();
    presence.publish("nas", "online");
    store.set("nas", list(["a"]));
    presence.publish("nas", "offline", "timeout");
    expect(rowsOf(store, "nas")).toEqual([]);
    presence.publish("nas", "online");
    expect(hostOf(store, "nas")?.status).toBe("ok");
    expect(rowsOf(store, "nas").map((session) => session.id)).toEqual(["a"]);
  });

  test("local has no presence and is always online", () => {
    const { store, presence } = build();
    presence.publish("local", "offline", "unreachable"); // never sent in practice; still ignored
    expect(hostOf(store, "local")).toEqual({ id: "local", name: "the-hub", status: "loading" });
    store.set("local", list(["l1"]));
    expect(hostOf(store, "local")).toEqual({
      id: "local",
      name: "the-hub",
      status: "ok",
      scannedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(store.answer().sessions.map((session) => [session.id, session.host.id])).toEqual([["l1", "local"]]);
  });

  test("the answer lists local first, then the registry order", () => {
    const { store } = build(["b", "a"]);
    store.set("a", list(["ra"]));
    store.set("local", list(["l"]));
    store.set("b", list(["rb"]));
    const ans = store.answer();
    expect(ans.hosts.map((host) => host.id)).toEqual(["local", "b", "a"]);
    expect(ans.sessions.map((session) => session.id)).toEqual(["l", "rb", "ra"]);
  });

  test("set emits a host change", () => {
    const { store, changes } = build();
    store.set("nas", list(["a"]));
    expect(changes).toEqual([
      {
        type: "host",
        part: {
          host: { id: "nas", name: "name-nas", status: "ok", scannedAt: "2026-01-02T00:00:00.000Z" },
          rows: [{ ...row("a"), host: { id: "nas", name: "name-nas" } }],
        },
      },
    ]);
  });

  test("a presence change emits a host change for that host", () => {
    const { store, presence, changes } = build();
    store.set("nas", list(["a"]));
    changes.length = 0;
    presence.publish("nas", "offline", "unreachable");
    expect(changes).toEqual([
      {
        type: "host",
        part: { host: { id: "nas", name: "name-nas", status: "offline", error: "unreachable" }, rows: [] },
      },
    ]);
  });

  test("a host added to or removed from the registry emits reset, and a removed host leaves the answer", () => {
    const { store, registry, presence, changes } = build();
    store.set("nas", list(["a"]));
    changes.length = 0;
    registry.add("pi");
    expect(changes).toEqual([{ type: "reset" }]);
    expect(store.answer().hosts.map((host) => host.id)).toEqual(["local", "nas", "pi"]);
    registry.remove("nas");
    expect(changes).toEqual([{ type: "reset" }, { type: "reset" }]);
    expect(store.answer().hosts.map((host) => host.id)).toEqual(["local", "pi"]);
    expect(rowsOf(store, "nas")).toEqual([]);
    // a late list or presence for the removed host changes nothing
    changes.length = 0;
    store.set("nas", list(["late"]));
    presence.publish("nas", "online");
    expect(changes).toEqual([]);
    // added again: its old list is gone
    registry.add("nas");
    expect(hostOf(store, "nas")?.status).toBe("loading");
  });

  test("a truncated list keeps the flag on the host part, and a full list has none", () => {
    const { store, changes } = build();
    store.set("nas", list(["a"], { truncated: true }));
    expect(hostOf(store, "nas")).toEqual({
      id: "nas",
      name: "name-nas",
      status: "ok",
      scannedAt: "2026-01-02T00:00:00.000Z",
      truncated: true,
    });
    expect(changes.at(-1)).toMatchObject({ type: "host", part: { host: { truncated: true } } });
    store.set("nas", list(["a"]));
    expect(hostOf(store, "nas")).toEqual({
      id: "nas",
      name: "name-nas",
      status: "ok",
      scannedAt: "2026-01-02T00:00:00.000Z",
    });
  });

  test("a renamed host emits reset and keeps its list", () => {
    const { store, registry, changes } = build();
    store.set("nas", list(["a"]));
    changes.length = 0;
    registry.rename("nas", "Big NAS");
    expect(changes).toEqual([{ type: "reset" }]);
    expect(rowsOf(store, "nas").map((row) => [row.id, row.host.name])).toEqual([["a", "Big NAS"]]);
  });

  test("a renamed host shows its new name", () => {
    const { store, registry } = build();
    store.set("nas", list(["a"]));
    registry.rename("nas", "Big NAS");
    expect(hostOf(store, "nas")?.name).toBe("Big NAS");
    expect(rowsOf(store, "nas")[0].host).toEqual({ id: "nas", name: "Big NAS" });
  });

  test("SessionsStore.set publishes sessions.change with type host for that host", () => {
    const { store, changes } = build();
    store.set("nas", list(["a"]));
    expect(changes.map((change) => (change.type === "host" ? change.part.host.id : change.type))).toEqual(["nas"]);
  });

  test("one throwing subscriber does not stop the others", () => {
    const { store, bus, changes } = build();
    bus.subscribe("sessions.change", () => {
      throw new Error("boom");
    });
    const late: StoreChange[] = [];
    bus.subscribe("sessions.change", (change) => late.push(change));
    expect(() => {
      store.set("nas", list(["a"]));
    }).not.toThrow();
    expect(changes).toHaveLength(1);
    expect(late).toHaveLength(1);
  });

  test("an unsubscribed listener gets no more changes", () => {
    const { store, bus } = build();
    const got: StoreChange[] = [];
    const off = bus.subscribe("sessions.change", (change) => got.push(change));
    off();
    store.set("nas", list(["a"]));
    expect(got).toEqual([]);
  });

  test("malformed items in a list are dropped", () => {
    const { store } = build();
    const bad = {
      scannedAt: "2026-01-02T00:00:00.000Z",
      available: true,
      sessions: [null, 7, "x", { id: 3 }, { id: "noinst" }, row("good")],
    } as unknown as SessionsPayload;
    expect(() => {
      store.set("nas", bad);
    }).not.toThrow();
    expect(rowsOf(store, "nas").map((session) => session.id)).toEqual(["good"]);
  });

  test("the constructor does not read presence.list()", () => {
    const { presence } = build();
    expect(presence.listCalls).toBe(0);
  });

  test("stop ends the registry and presence subscriptions and the listeners", () => {
    const { store, bus, changes } = build();
    store.stop();
    expect(bus.open("hosts.changed")).toBe(0);
    expect(bus.open("host.presence")).toBe(0);
    store.set("nas", list(["a"]));
    expect(changes).toEqual([]);
  });
});

describe("SessionsStore.listen", () => {
  test("a node.sessions message sets the list of that host, as set does, until the listen ends", () => {
    const viaSet = build().store;
    const { store } = build();
    const bus = new MessageBus<HubTopics>();
    const off = store.listen(bus);
    const value: SessionsPayload = { scannedAt: "2026-12-06T00:00:00.000Z", available: true, sessions: [] };

    viaSet.set("nas", value);
    bus.publish("node.sessions", { host: "nas", value });

    expect(hostOf(store, "nas")?.scannedAt).toBe(value.scannedAt);
    expect(store.answer()).toEqual(viaSet.answer());
    off();
    bus.publish("node.sessions", { host: "nas", value: { ...value, scannedAt: "2026-12-06T00:01:00.000Z" } });
    expect(hostOf(store, "nas")?.scannedAt).toBe(value.scannedAt);
  });
});
