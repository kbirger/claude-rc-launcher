import { expect, test } from "bun:test";
import { InstanceList } from "../../src/instances/InstanceList";
import type { Instances } from "../../src/instances/types";

const inst = { id: "a", path: "/p", name: "n", state: "active", startedAt: null };

test("a read gives the list with memory, and the time at which it started", async () => {
  let now = 1000;
  const instances = {
    list: () => ((now = 9000), Promise.resolve([inst])),
    memory: () => Promise.resolve(new Map([["a", 5]])),
  } as unknown as Instances;
  const list = new InstanceList(instances, { find: () => Promise.resolve(new Map()) }, () => now);
  expect(await list.read()).toEqual({ readAt: new Date(1000).toISOString(), instances: [{ ...inst, memory: 5 }] });
});
