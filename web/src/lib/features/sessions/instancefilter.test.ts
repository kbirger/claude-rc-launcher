// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import {
  GROUPS_KEY,
  INSTANCE_FILTER_KEY,
  inInstances,
  pruneKeys,
  readKeys,
  toggleKey,
  writeKeys,
} from "./instancefilter";
import type { NodeGroup } from "./sessiongroups";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

const groups: NodeGroup[] = [
  { id: "a", name: "a", instances: [{ key: "a|x", id: "x", name: "x", rows: [], running: 0 }] },
];

test("the storage keys", () => {
  expect(INSTANCE_FILTER_KEY).toBe("claude-rc-instances");
  expect(GROUPS_KEY).toBe("claude-rc-session-groups");
});

test("toggleKey adds and removes a key", () => {
  expect(toggleKey(["a|x"], "a|x")).toEqual([]);
  expect(toggleKey([], "a|x")).toEqual(["a|x"]);
});

test("pruneKeys keeps only the keys that are options", () => {
  expect(pruneKeys(["a|x", "b|x", "gone|y"], groups)).toEqual(["a|x"]);
});

test("inInstances: an empty selection means all", () => {
  expect(inInstances([], "a|x")).toBe(true);
  expect(inInstances(["b|x"], "a|x")).toBe(false);
  expect(inInstances(["a|x"], "a|x")).toBe(true);
});

test("writeKeys then readKeys gives the keys back", () => {
  writeKeys(GROUPS_KEY, ["a|x"]);
  expect(readKeys(GROUPS_KEY)).toEqual(["a|x"]);
});

test.each(["{", "5", "[1]"])("readKeys ignores the bad value %s", (value) => {
  sessionStorage.setItem(GROUPS_KEY, value);
  expect(readKeys(GROUPS_KEY)).toEqual([]);
});

test("blocked storage does not throw", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  expect(readKeys(INSTANCE_FILTER_KEY)).toEqual([]);
  expect(() => writeKeys(INSTANCE_FILTER_KEY, ["a|x"])).not.toThrow();
});
