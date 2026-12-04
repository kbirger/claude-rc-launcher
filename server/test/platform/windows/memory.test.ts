import { expect, test } from "bun:test";
import { treeMemory } from "../../../src/platform/windows/memory";
import type { WinProcess } from "../../../src/platform/windows/memory";

const entry = (pid: number, ppid: number, created: bigint, privateBytes: number): WinProcess => ({
  pid,
  ppid,
  created,
  privateBytes,
});
const roots = new Map([["a", 10]]);

test("sums the root and all descendants", () => {
  const list = [entry(10, 1, 1n, 100), entry(11, 10, 2n, 20), entry(12, 11, 3n, 3), entry(13, 1, 4n, 1000)];
  expect([...treeMemory(list, roots, new Map())]).toEqual([["a", 123]]);
});

test("a child older than its parent is a reused pid and is skipped", () => {
  expect(treeMemory([entry(10, 1, 5n, 100), entry(11, 10, 2n, 20)], roots, new Map()).get("a")).toBe(100);
});

test("background trees are added once, also when inside the instance tree", () => {
  const list = [entry(10, 1, 1n, 100), entry(11, 10, 2n, 20), entry(30, 1, 2n, 5), entry(31, 30, 3n, 1)];
  expect(treeMemory(list, roots, new Map([["a", [11, 30, 30]]])).get("a")).toBe(126);
});

test("a root that is not in the snapshot gives no entry", () => {
  expect(treeMemory([entry(30, 1, 2n, 5)], roots, new Map([["a", [30]]])).size).toBe(0);
});

test("a parent cycle ends", () => {
  expect(treeMemory([entry(10, 11, 1n, 1), entry(11, 10, 1n, 2)], roots, new Map()).get("a")).toBe(3);
});
