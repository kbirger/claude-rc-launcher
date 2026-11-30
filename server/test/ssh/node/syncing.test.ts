import { describe, expect, test } from "bun:test";
import type { Instances } from "../../../src/instances/InstanceService";
import { CHANGING, serialSync, withSync } from "../../../src/ssh/node/syncing";

/** Instances whose methods each record their name and resolve at once. */
function recorded(log: string[]): Instances {
  const methods: Record<string, () => Promise<unknown>> = {};

  for (const name of [...CHANGING, "list"])
    methods[name] = () => {
      log.push(name);
      return Promise.resolve(name === "list" ? [] : undefined);
    };

  return methods as unknown as Instances;
}

describe("withSync", () => {
  test("calls sync after each method in CHANGING and not after list", async () => {
    const log: string[] = [];
    const instances = withSync(recorded(log), () => {
      log.push("sync");
      return Promise.resolve();
    });
    const methods = instances as unknown as Record<string, () => Promise<unknown>>;

    for (const name of CHANGING) {
      log.length = 0;
      await methods[name]?.();
      expect(log).toEqual([name, "sync"]);
    }

    log.length = 0;
    await instances.list();
    expect(log).toEqual(["list"]);
  });
});

describe("serialSync", () => {
  test("a failing reconcile is one log line with the exact text, and the next sync still runs", async () => {
    const logged: string[] = [];
    let runs = 0;
    const { sync } = serialSync(
      () => {
        runs += 1;
        return runs === 1 ? Promise.reject(new Error("list failed")) : Promise.resolve();
      },
      (line) => logged.push(line),
    );

    await sync();
    await sync();
    expect(runs).toBe(2);
    expect(logged).toEqual(["ssh controls: cannot update: list failed"]);
  });

  test("settled waits for a sync that is in flight", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let done = false;
    const { sync, settled } = serialSync(
      async () => {
        await gate;
        done = true;
      },
      () => {},
    );

    void sync();
    const waiting = settled().then(() => done);
    release();
    expect(await waiting).toBe(true);
  });
});
