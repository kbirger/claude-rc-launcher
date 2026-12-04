import { expect, test } from "bun:test";
import { InstanceIndex } from "../../src/instances/InstanceIndex";
import type { InstancesEvent } from "../../src/instances/InstanceIndex";
import { listWithMemory } from "../../src/instances/memorylist";
import type { Instance, Instances } from "../../src/instances/types";

const MIB = 1024 * 1024;
const base: Instance = { id: "a", path: "/p", name: "n", state: "active", startedAt: null };
const none = () => Promise.resolve(new Map<string, number[]>());

function fake() {
  const state = { list: [base], memory: new Map<string, number>(), failList: false, scans: 0 };
  const instances = {
    list: () => {
      state.scans++;
      return state.failList ? Promise.reject(new Error("x")) : Promise.resolve(state.list);
    },
    memory: () => Promise.resolve(state.memory),
  } as unknown as Instances;
  return { state, instances };
}

function setup(clock = { now: 1000 }) {
  const f = fake();
  const events: InstancesEvent[] = [];
  const index = new InstanceIndex({
    instances: f.instances,
    background: none,
    combineMs: 0,
    now: () => clock.now,
    log: () => {},
    source: { start: () => {}, stop: () => {}, setActive: () => {} },
  });
  index.subscribe((event) => events.push(event));
  index.start();
  const scan = async () => {
    index.trigger({ scope: "all" });
    await index.settled();
  };
  return { ...f, index, events, scan };
}

test("memory is merged by id", async () => {
  const f = fake();
  f.state.memory.set("a", 5);
  expect(await listWithMemory(f.instances, none)).toEqual([{ ...base, memory: 5 }]);
});

test("a failing or hanging memory read gives the list without memory", async () => {
  const f = fake();
  const failing = { ...f.instances, memory: () => Promise.reject(new Error("x")) } as Instances;
  const hanging = { ...f.instances, memory: () => new Promise<never>(() => {}) } as Instances;
  expect(await listWithMemory(failing, none)).toEqual([base]);
  expect(await listWithMemory(hanging, none, 10)).toEqual([base]);
});

test("a failing lookup still gives unit memory", async () => {
  const f = fake();
  f.state.memory.set("a", 5);
  const list = await listWithMemory(f.instances, () => Promise.reject(new Error("x")));
  expect(list[0].memory).toBe(5);
});

test("the first scan emits, and no change emits nothing", async () => {
  const t = setup();
  await t.index.settled();
  await t.scan();
  expect(t.events).toHaveLength(1);
});

test("a state change emits", async () => {
  const t = setup();
  await t.index.settled();
  t.state.list = [{ ...base, state: "failed" }];
  await t.scan();
  expect(t.events.at(-1)?.instances[0].state).toBe("failed");
});

for (const [name, from, to, emits] of [
  ["20 MiB on 1 GiB is below 5 percent", 1024, 1044, false],
  ["20 MiB on 100 MiB", 100, 120, true],
  ["10 MiB on 100 MiB is below 16 MiB", 100, 110, false],
] as const) {
  test(`memory change: ${name}`, async () => {
    const t = setup();
    await t.index.settled();
    t.state.memory.set("a", from * MIB);
    await t.scan();
    const before = t.events.length;
    t.state.memory.set("a", to * MIB);
    await t.scan();
    expect(t.events.length - before).toBe(emits ? 1 : 0);
  });
}

test("memory that appears or disappears emits", async () => {
  const t = setup();
  await t.index.settled();
  t.state.memory.set("a", 1);
  await t.scan();
  t.state.memory.delete("a");
  await t.scan();
  expect(t.events).toHaveLength(3);
});

test("scannedAt is the start of the scan", async () => {
  const clock = { now: 1000 };
  const f = fake();
  const index = new InstanceIndex({
    instances: { ...f.instances, list: () => ((clock.now = 9000), Promise.resolve([base])) } as Instances,
    background: none,
    combineMs: 0,
    now: () => clock.now,
    source: { start: () => {}, stop: () => {}, setActive: () => {} },
  });
  index.start();
  await index.settled();
  expect(index.latest()?.scannedAt).toBe(new Date(1000).toISOString());
});

test("a trigger during a scan scans again", async () => {
  const t = setup();
  t.index.trigger({ scope: "all" });
  await t.index.settled();
  expect(t.state.scans).toBe(2);
});

test("the live scope is ignored", async () => {
  const t = setup();
  await t.index.settled();
  t.index.trigger({ scope: "live" });
  await t.index.settled();
  expect(t.state.scans).toBe(1);
});

test("a failing list keeps the last event", async () => {
  const t = setup();
  await t.index.settled();
  t.state.failList = true;
  await t.scan();
  expect(t.index.latest()?.instances).toEqual([base]);
});
