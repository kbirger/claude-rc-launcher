import { expect, test } from "bun:test";
import { WinInstanceAgents } from "../../../src/platform/windows/WinInstanceAgents";
import type { WinInstanceAgent } from "../../../src/platform/windows/WinInstanceAgents";

const transport = { listen: () => Promise.reject(new Error("not used")) };

function make(create: () => WinInstanceAgent) {
  const logs: string[] = [];
  let count = 0;
  const agents = new WinInstanceAgents({
    pipe: () => ({ name: `pipe-${(count += 1)}`, transport }),
    create,
    log: (line) => void logs.push(line),
  });
  return { agents, logs };
}

test("a close waits for a start that still runs, so that no pipe stays open", async () => {
  const calls: string[] = [];
  const opened = Promise.withResolvers<string>();
  const { agents } = make(() => ({
    start: () => opened.promise.finally(() => calls.push("started")),
    stop: () => Promise.resolve(void calls.push("stopped")),
  }));
  expect(agents.open("one")).toBe("pipe-1");
  const closed = agents.closeAll();
  expect(calls).toEqual([]);
  opened.resolve("pipe-1");
  await closed;
  expect(calls).toEqual(["started", "stopped"]);
});

test("a start and a stop that fail are one line each and stop nothing else", async () => {
  const { agents, logs } = make(() => ({
    start: () => Promise.reject(new Error("no pipe")),
    stop: () => Promise.reject(new Error("no end")),
  }));
  agents.open("one");
  await agents.close("one");
  await agents.close("one");
  expect(logs).toEqual(["ssh agent of one: cannot start: no pipe", "ssh agent of one: cannot stop: no end"]);
});
