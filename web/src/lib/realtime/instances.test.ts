import { beforeEach, expect, test, vi } from "vitest";
import { QueryClient } from "@tanstack/svelte-query";
import { createInstancesStream, INSTANCE_STATUS_KEY } from "./instances";
import { lastReadAt, listInstances, pushedLists, unsupportedHosts, type Instance } from "../features/instances/api";
import { instancesQuery } from "../features/instances/queries";

class FakeES {
  static all: FakeES[] = [];
  readyState = 1;
  closed = false;
  listeners: Record<string, ((value: object) => void)[]> = {};
  constructor(public url: string) {
    FakeES.all.push(this);
  }
  addEventListener(item: string, file: (value: object) => void) {
    (this.listeners[item] ??= []).push(file);
  }
  close() {
    this.closed = true;
  }
  send(item: string, data: unknown) {
    for (const file of this.listeners[item] ?? []) file({ data: JSON.stringify(data) });
  }
}

const inst = (id: string): Instance => ({ id, path: "/p", name: id, state: "active", startedAt: null });
const part = (id: string, instances: Instance[], extra: object = {}) => ({
  host: { id, name: id, status: "ok", scannedAt: "2026-01-02T00:00:00.000Z", ...extra },
  instances,
});

let client: QueryClient;
const stream = () =>
  createInstancesStream({
    client,
    open: (url) => new FakeES(url) as unknown as EventSource,
    log: { info() {}, warn() {} },
    visibility: { hidden: () => false, onChange: () => () => {} },
  });
const list = (host: string) => client.getQueryData<Instance[]>(["instances", host]);

beforeEach(() => {
  FakeES.all = [];
  client = new QueryClient();
  lastReadAt.clear();
  unsupportedHosts.clear();
  pushedLists.clear();
});

test("two callers share one stream, and the last release closes it", () => {
  const text = stream();
  const first = text.acquire();
  const second = text.acquire();
  expect(FakeES.all.map((es) => es.url)).toEqual(["/api/instances/events"]);
  first();
  expect(FakeES.all[0].closed).toBe(false);
  second();
  expect(FakeES.all[0].closed).toBe(true);
});

test("a snapshot fills each host, and a host event replaces one", () => {
  stream().acquire();
  FakeES.all[0].send("snapshot", { hosts: [part("a", [inst("1")]), part("b", [inst("2")])] });
  FakeES.all[0].send("host", part("b", [inst("3")]));
  expect(list("a")).toEqual([inst("1")]);
  expect(list("b")).toEqual([inst("3")]);
});

test("a host event from an older node without the SSH and sudo settings is applied", () => {
  stream().acquire();
  const settings = { createSession: true, spawnMode: "same-dir" as const };
  FakeES.all[0].send("host", part("a", [{ ...inst("1"), settings }]));
  expect(list("a")).toEqual([{ ...inst("1"), settings }]);
  expect(list("a")?.[0].settings).toStrictEqual(settings);
});

test("a host part that fails isComplete is not applied", () => {
  stream().acquire();
  FakeES.all[0].send("host", { instances: [inst("1")] });
  FakeES.all[0].send("host", { host: part("a", []).host });
  FakeES.all[0].send("host", { host: part("b", []).host, instances: "none" });
  expect(list("a")).toBeUndefined();
  expect(list("b")).toBeUndefined();
  expect(client.getQueryData([...INSTANCE_STATUS_KEY, "a"])).toBeUndefined();
  expect(client.getQueryData([...INSTANCE_STATUS_KEY, "b"])).toBeUndefined();
});

test("a snapshot skips a host part that fails isComplete and applies the others", () => {
  stream().acquire();
  FakeES.all[0].send("snapshot", {
    hosts: [{ instances: [inst("9")] }, part("a", [inst("1")]), { host: part("b", []).host }],
  });
  expect(list("a")).toEqual([inst("1")]);
  expect(list("b")).toBeUndefined();
  expect(client.getQueryData([...INSTANCE_STATUS_KEY, "b"])).toBeUndefined();
});

test("a list that is older than the last read is dropped", () => {
  stream().acquire();
  client.setQueryData(["instances", "a"], []);
  lastReadAt.set("a", "2026-01-03T00:00:00.000Z");
  FakeES.all[0].send("host", part("a", [inst("stopped")]));
  expect(list("a")).toEqual([]);
});

test("an offline part keeps the data and sets the status", () => {
  stream().acquire();
  client.setQueryData(["instances", "a"], [inst("1")]);
  FakeES.all[0].send("host", part("a", [], { status: "offline", error: "unreachable" }));
  expect(list("a")).toEqual([inst("1")]);
  expect(client.getQueryData([...INSTANCE_STATUS_KEY, "a"])).toMatchObject({ status: "offline" });
});

test("an unsupported host polls every 30 s and reads again once; others do not poll", () => {
  const spy = vi.spyOn(client, "invalidateQueries");
  stream().acquire();
  expect(instancesQuery("a").refetchInterval()).toBe(false);
  FakeES.all[0].send("host", part("a", [], { status: "unsupported" }));
  FakeES.all[0].send("host", part("a", [], { status: "unsupported" }));
  expect(instancesQuery("a").refetchInterval()).toBe(30_000);
  expect(spy).toHaveBeenCalledTimes(1);
  FakeES.all[0].send("host", part("a", []));
  expect(instancesQuery("a").refetchInterval()).toBe(false);
});

test("a read keeps its time", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("[]", { headers: { "x-instances-read-at": "2026-01-01T00:00:00.000Z" } })),
  );
  await listInstances("a");
  expect(lastReadAt.get("a")).toBe("2026-01-01T00:00:00.000Z");
  vi.unstubAllGlobals();
});

test("an HTTP answer older than a pushed list does not overwrite it", async () => {
  let answer!: (response: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answer = resolve)));
  stream().acquire();
  const read = listInstances("a");
  FakeES.all[0].send("host", part("a", [inst("new")]));
  answer(new Response("[]", { headers: { "x-instances-read-at": "2026-01-01T00:00:00.000Z" } }));
  expect(await read).toEqual([inst("new")]);
  vi.unstubAllGlobals();
});
