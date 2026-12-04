import { expect, test } from "vitest";
import type { HostInfo } from "../hosts";
import type { ReleaseNotes } from "./api";
import { gateOf, pendingRange } from "./updategate";

const notes = (over: Partial<ReleaseNotes>): ReleaseNotes => ({
  releases: [],
  complete: true,
  breaking: false,
  manual: false,
  manualHub: false,
  manualNode: false,
  ...over,
});
const host = (item: Partial<HostInfo>): HostInfo => ({ id: "n1", name: "n", status: "ok", ...item });
const range = { from: "1.0.0", to: "1.1.0" };
const gate = (over: Partial<ReleaseNotes>) => gateOf(range, "n1", { data: notes(over), isError: false });

test("pendingRange starts at the older of service and client", () => {
  expect(pendingRange(host({ version: "1.1.0", clientVersion: "1.0.0" }), "1.2.0")).toEqual({
    from: "1.0.0",
    to: "1.2.0",
  });
  expect(pendingRange(host({}), "1.2.0")).toBeUndefined();
  expect(pendingRange(host({ version: "dev" }), "1.2.0")).toBeUndefined();
});
test("pendingRange keeps a test build as it is", () => {
  const test = "1.2.0-test.main.abcdef0";
  expect(pendingRange(host({ version: "1.2.0", clientVersion: test }), "1.2.0")).toEqual({ from: test, to: "1.2.0" });
});

test("gateOf", () => {
  expect(gate({})).toBe("open");
  expect(gate({ breaking: true })).toBe("review");
  expect(gate({ breaking: true, manual: true })).toBe("locked");
  expect(gate({ complete: false })).toBe("unknown");
  expect(gate({ complete: false, breaking: true })).toBe("review");
  expect(gate({ complete: false, manual: true })).toBe("locked");
  expect(gateOf(range, "n1", { isError: false })).toBe("loading");
  expect(gateOf(range, "n1", { isError: true })).toBe("unknown");
  expect(gateOf(undefined, "n1", { isError: false })).toBe("unknown");
});

test("a manual step locks only its target", () => {
  const of = (id: string, over: Partial<ReleaseNotes>) => gateOf(range, id, { data: notes(over), isError: false });
  expect(of("local", { manualHub: true })).toBe("locked");
  expect(of("n1", { manualHub: true })).toBe("open");
  expect(of("n1", { manualNode: true })).toBe("locked");
  expect(of("local", { manualNode: true })).toBe("open");
  expect(of("n1", { manualHub: true, breaking: true })).toBe("review");
});
