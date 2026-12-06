import { expect, test } from "vitest";
import type { ProcessNode } from "./api";
import { processForest, treeStatusText, type TreeItem } from "./processorder";

const node = (pid: number, ppid: number, total: number): ProcessNode => ({
  pid,
  ppid,
  name: `p${pid}`,
  bytes: total,
  total,
});
const shape = (items: TreeItem[]): unknown[] => items.map((item) => [item.pid, shape(item.children)]);

test("processForest sorts siblings by total, and a row without its parent is a root", () => {
  const forest = processForest([node(1, 0, 100), node(2, 1, 10), node(3, 1, 50), node(9, 77, 500)]);
  expect(shape(forest)).toEqual([
    [9, []],
    [
      1,
      [
        [3, []],
        [2, []],
      ],
    ],
  ]);
});

test("processForest ends on a parent loop and keeps every row once", () => {
  expect(shape(processForest([node(1, 2, 10), node(2, 1, 20), node(3, 1, 90)]))).toEqual([
    [
      1,
      [
        [3, []],
        [2, []],
      ],
    ],
  ]);
  expect(shape(processForest([node(5, 5, 10)]))).toEqual([[5, []]]);
});

test("each status has its text, and ok has none", () => {
  expect(treeStatusText).toEqual({
    loading: "Loading processes...",
    ended: "This session no longer runs.",
    offline: "The node is offline.",
    unsupported: "Update this node to see processes.",
    busy: "This node has too many open process trees.",
    error: "The node could not read the processes.",
  });
});
