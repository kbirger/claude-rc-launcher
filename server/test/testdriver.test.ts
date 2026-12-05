import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Config } from "../src/config/parse";
import { NodeEvents } from "../src/hosts/NodeEvents";
import { testDriver } from "./testdriver";

describe("testDriver", () => {
  test("its SSH wiring needs no folder and no deployer, and keeps its files in a temporary folder", () => {
    const cfg = { scope: "user" } as Config;
    const driver = testDriver(cfg);
    // Building the wiring calls nothing on the instances.
    const node = driver.ssh({ cfg, instances: driver.instances(), events: new NodeEvents() });

    expect(node.ssh?.dir.startsWith(tmpdir())).toBe(true);
  });
});
