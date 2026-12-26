import { describe, expect, test } from "bun:test";
import { GrantTable } from "../../../src/ssh/node/GrantTable";

const WEB = { grantId: "g1", instanceId: "inst1", targetId: "web1" };

describe("GrantTable", () => {
  test("finds the grant of an instance for a target, and of no other pair", () => {
    const table = new GrantTable();
    table.add(WEB);

    expect(table.find("inst1", "web1")).toBe("g1");
    expect(table.find("inst2", "web1")).toBeUndefined();
    expect(table.find("inst1", "web2")).toBeUndefined();
  });

  test("a test grant and a maintenance grant are not grants of a real instance", () => {
    const table = new GrantTable();
    table.add({ ...WEB, instanceId: "test" });
    table.add({ ...WEB, grantId: "g2", instanceId: "maintenance" });

    expect(table.find("inst1", "web1")).toBeUndefined();
  });

  test("the newest grant of a pair comes first, and the older one after it is gone", () => {
    const table = new GrantTable();
    table.add(WEB);
    table.add({ ...WEB, grantId: "g2" });

    expect(table.find("inst1", "web1")).toBe("g2");
    table.remove("g2");
    expect(table.find("inst1", "web1")).toBe("g1");
  });

  test("remove ignores an unknown id, and clear removes every grant", () => {
    const table = new GrantTable();
    table.add(WEB);
    table.remove("nope");
    expect(table.find("inst1", "web1")).toBe("g1");
    table.clear();
    expect(table.find("inst1", "web1")).toBeUndefined();
  });
});
