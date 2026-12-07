import { expect, test } from "bun:test";
import type { InstancesEvent } from "../../src/instances/InstanceIndex";
import { listWithMemory } from "../../src/instances/memorylist";
import type { Instance, Instances } from "../../src/instances/types";
import { TimersScheduler } from "../../src/shared/TimersScheduler";
import { fakeTimers } from "../faketimers";
import { newNodeBus, onNodeEvent } from "../nodebus";
import { testInstanceIndex } from "../wiring";

const MIB = 1024 * 1024;
const base: Instance = { id: "a", path: "/p", name: "n", state: "active", startedAt: null };
const none = { find: () => Promise.resolve(new Map<string, { pid: number }[]>()) };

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
  const made = fake();
  const events: InstancesEvent[] = [];
  const bus = newNodeBus();
  onNodeEvent(bus, (event) => events.push(event as InstancesEvent));
  const index = testInstanceIndex({
    sink: bus,
    instances: made.instances,
    background: none,
    combineMs: 0,
    now: () => clock.now,
    log: () => {},
    scheduler: new TimersScheduler(fakeTimers()),
  });
  index.start();

  const scan = async () => {
    index.trigger({ scope: "all" });
    await index.settled();
  };

  return { ...made, index, events, scan };
}

test("memory is merged by id", async () => {
  const made = fake();
  made.state.memory.set("a", 5);
  expect(await listWithMemory(made.instances, none)).toEqual([{ ...base, memory: 5 }]);
});

test("a failing or hanging memory read gives the list without memory", async () => {
  const made = fake();
  const failing = { ...made.instances, memory: () => Promise.reject(new Error("x")) } as Instances;
  const hanging = { ...made.instances, memory: () => new Promise<never>(() => {}) } as Instances;
  expect(await listWithMemory(failing, none)).toEqual([base]);
  expect(await listWithMemory(hanging, none, 10)).toEqual([base]);
});

test("a failing lookup still gives unit memory", async () => {
  const made = fake();
  made.state.memory.set("a", 5);
  const list = await listWithMemory(made.instances, { find: () => Promise.reject(new Error("x")) });
  expect(list[0].memory).toBe(5);
});

test("the first scan emits, and no change emits nothing", async () => {
  const rig = setup();
  await rig.index.settled();
  await rig.scan();
  expect(rig.events).toHaveLength(1);
});

test("a state change emits", async () => {
  const rig = setup();
  await rig.index.settled();
  rig.state.list = [{ ...base, state: "failed" }];
  await rig.scan();
  expect(rig.events.at(-1)?.instances[0].state).toBe("failed");
});

for (const [name, from, to, emits] of [
  ["20 MiB on 1 GiB is below 5 percent", 1024, 1044, false],
  ["20 MiB on 100 MiB", 100, 120, true],
  ["10 MiB on 100 MiB is below 16 MiB", 100, 110, false],
] as const) {
  test(`memory change: ${name}`, async () => {
    const rig = setup();
    await rig.index.settled();
    rig.state.memory.set("a", from * MIB);
    await rig.scan();
    const before = rig.events.length;
    rig.state.memory.set("a", to * MIB);
    await rig.scan();
    expect(rig.events.length - before).toBe(emits ? 1 : 0);
  });
}

test("memory that appears or disappears emits", async () => {
  const rig = setup();
  await rig.index.settled();
  rig.state.memory.set("a", 1);
  await rig.scan();
  rig.state.memory.delete("a");
  await rig.scan();
  expect(rig.events).toHaveLength(3);
});

test("scannedAt is the start of the scan", async () => {
  const clock = { now: 1000 };
  const made = fake();
  const index = testInstanceIndex({
    instances: { ...made.instances, list: () => ((clock.now = 9000), Promise.resolve([base])) },
    background: none,
    combineMs: 0,
    now: () => clock.now,
    scheduler: new TimersScheduler(fakeTimers()),
  });
  index.start();
  await index.settled();
  expect(index.latest()?.scannedAt).toBe(new Date(1000).toISOString());
});

test("a trigger during a scan scans again", async () => {
  const rig = setup();
  rig.index.trigger({ scope: "all" });
  await rig.index.settled();
  expect(rig.state.scans).toBe(2);
});

test("the live scope is ignored", async () => {
  const rig = setup();
  await rig.index.settled();
  rig.index.trigger({ scope: "live" });
  await rig.index.settled();
  expect(rig.state.scans).toBe(1);
});

test("a failing list keeps the last event", async () => {
  const rig = setup();
  await rig.index.settled();
  rig.state.failList = true;
  await rig.scan();
  expect(rig.index.latest()?.instances).toEqual([base]);
});

test("a read that hangs keeps the last memory and starts no second read", async () => {
  const made = fake();
  let reads = 0;
  let hang = false;
  const instances = {
    ...made.instances,
    memory: () => (reads++, hang ? new Promise<never>(() => {}) : Promise.resolve(new Map([["a", 5]]))),
  } as Instances;
  await listWithMemory(instances, none, 10);
  hang = true;
  expect((await listWithMemory(instances, none, 10))[0].memory).toBe(5);
  expect((await listWithMemory(instances, none, 10))[0].memory).toBe(5);
  expect(reads).toBe(2);
});
