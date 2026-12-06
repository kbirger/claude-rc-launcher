import { expect, spyOn, test } from "bun:test";
import type { Config } from "../../src/config/parse";
import { assembleNode } from "../../src/dependency-injection/node";
import { NodeStreamState } from "../../src/hosts/NodeStreamState";
import type { Instances } from "../../src/instances/types";
import { newNodeBus } from "../nodebus";
import { testNodeInput } from "../wiring";

test("assembleNode starts nothing", async () => {
  let reads = 0;
  // With `claudeHome`, a started session index reads the list and arms its timers.
  const instances = {
    list: () => (reads++, Promise.resolve([])),
    claudeHome: () => Promise.resolve({ path: "/nonexistent", home: "/nonexistent" }),
  } as Partial<Instances> as Instances;
  const timeout = spyOn(globalThis, "setTimeout");
  const interval = spyOn(globalThis, "setInterval");

  try {
    const { loaded, replace } = testNodeInput({
      cfg: { mode: "node", name: "n", roots: ["/srv"] } as unknown as Config,
      instances,
      auth: async (_context, next) => next(),
      sshUsable: () => Promise.resolve(false),
      events: new NodeStreamState(newNodeBus()),
    });
    const parts = assembleNode(loaded, replace);

    expect(parts.instanceFeed).toBeDefined();
    expect(timeout).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
    interval.mockRestore();
  }

  await Bun.sleep(10);
  expect(reads).toBe(0);
});
