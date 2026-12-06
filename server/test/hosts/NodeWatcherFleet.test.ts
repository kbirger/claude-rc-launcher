import { expect, test } from "bun:test";
import type { HostEntry } from "../../src/hosts/HostRegistry";
import { NodeWatcherFleet } from "../../src/hosts/NodeWatcherFleet";

test("the fleet makes one watcher for each host after start(), and none before", async () => {
  const made: string[] = [];
  const entry = (id: string): HostEntry => ({
    host: { id } as Partial<HostEntry["host"]> as HostEntry["host"],
    client: { call: () => Promise.reject(new Error("none")), stream: () => Promise.reject(new Error("none")) },
    source: "managed",
  });
  const registry = { list: () => [entry("nas"), entry("pi")], get: () => undefined, onChange: () => () => {} };
  const fleet = new NodeWatcherFleet({
    registry,
    log: { clear: () => {} },
    clock: { wait: () => Promise.resolve() },
    bus: { publish: () => {}, subscribe: () => () => {} },
    board: { list: () => [], statusOf: () => undefined, forget: () => {}, clear: () => {}, publish: () => {} },
    createWatcher: ({ host }) => {
      made.push(host);

      return { run: () => Promise.resolve(), endRestartWindow: () => {} };
    },
  });

  await Bun.sleep(5);
  expect(made).toEqual([]);
  fleet.start();
  await Bun.sleep(5);
  expect(made).toEqual(["nas", "pi"]);
  fleet.stop();
});
