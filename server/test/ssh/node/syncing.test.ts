import { describe, expect, test } from "bun:test";
import type { Instances } from "../../../src/instances/InstanceService";
import { CHANGING, withSync } from "../../../src/ssh/node/syncing";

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
