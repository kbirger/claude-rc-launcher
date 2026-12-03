import { expect, test } from "vitest";
import type { HostInfo } from "../hosts";
import type { ReleaseNotes } from "./api";
import { combineGates, gateOf, pendingRange } from "./updategate";

const notes = (over: Partial<ReleaseNotes>): ReleaseNotes => ({
  releases: [],
  complete: true,
  breaking: false,
  manual: false,
  ...over,
});
const host = (item: Partial<HostInfo>): HostInfo => ({ id: "n1", name: "n", status: "ok", ...item });
const range = { from: "1.0.0", to: "1.1.0" };
const gate = (over: Partial<ReleaseNotes>) => gateOf(range, { data: notes(over), isError: false });

test("pendingRange starts at the older of service and client", () => {
  expect(pendingRange(host({ version: "1.1.0", clientVersion: "1.0.0" }), "1.2.0")).toEqual({
    from: "1.0.0",
    to: "1.2.0",
  });
  expect(pendingRange(host({}), "1.2.0")).toBeUndefined();
  expect(pendingRange(host({ version: "dev" }), "1.2.0")).toBeUndefined();
});
test("gateOf", () => {
  expect(gate({})).toBe("open");
  expect(gate({ breaking: true })).toBe("review");
  expect(gate({ breaking: true, manual: true })).toBe("locked");
  expect(gate({ complete: false })).toBe("unknown");
  expect(gate({ complete: false, breaking: true })).toBe("review");
  expect(gate({ complete: false, manual: true })).toBe("locked");
  expect(gateOf(range, { isError: false })).toBe("loading");
  expect(gateOf(range, { isError: true })).toBe("unknown");
  expect(gateOf(undefined, { isError: false })).toBe("unknown");
});
test("combineGates", () => {
  expect(combineGates(["open", "review", "locked"])).toBe("locked");
  expect(combineGates(["open", "unknown"])).toBe("unknown");
  expect(combineGates(["review", "loading"])).toBe("loading");
  expect(combineGates([])).toBe("open");
});
