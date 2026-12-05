import { describe, expect, test } from "bun:test";
import type { ProcessRow } from "../../src/sessions/processes";
import { treeNodes } from "../../src/sessions/treecap";

const row = (pid: number, ppid: number, bytes: number): ProcessRow => ({ pid, ppid, name: "node", bytes });

describe("treeNodes", () => {
  test("a total is the row and all its descendants, in the order of the rows", () => {
    const { processes, truncated } = treeNodes([row(1, 0, 10), row(2, 1, 5), row(3, 2, 2), row(4, 1, 1)]);
    expect(processes.map((node) => [node.pid, node.total])).toEqual([
      [1, 18],
      [2, 7],
      [3, 2],
      [4, 1],
    ]);
    expect(truncated).toBeUndefined();
  });

  test("totals include the rows that are cut", () => {
    const result = treeNodes([row(1, 0, 10), row(2, 1, 5), row(3, 1, 3)], 2);
    expect(result.processes.map((node) => node.pid)).toEqual([1, 2]);
    expect(result.processes[0].total).toBe(18);
    expect(result.truncated).toBe(true);
  });

  test("500 rows give 200, each with its parent, and the largest stay", () => {
    // 100 small parents under the root, each with 4 children. The children are larger than their parents.
    const rows = [row(1, 0, 1)];

    for (let parent = 0; parent < 100; parent++) {
      const pid = 1000 + parent * 10;
      rows.push(row(pid, 1, 1));
      for (let child = 1; child <= 4; child++) rows.push(row(pid + child, pid, parent * 10 + child + 100));
    }

    const { processes, truncated } = treeNodes(rows.slice(0, 500));
    const kept = new Set(processes.map((node) => node.pid));
    expect(processes.length).toBe(200);
    expect(truncated).toBe(true);
    expect(processes.every((node) => node.ppid === 0 || kept.has(node.ppid))).toBe(true);
    expect(kept.has(1984)).toBe(true);
  });

  test("keeps only the fields of a node, and a loop of parents does not hang", () => {
    const loop = [{ ...row(1, 2, 4), commandLine: "secret" }, row(2, 1, 6)];
    expect(treeNodes(loop).processes).toEqual([
      { pid: 1, ppid: 2, name: "node", bytes: 4, total: 10 },
      { pid: 2, ppid: 1, name: "node", bytes: 6, total: 10 },
    ]);
    expect(treeNodes(loop, 1).processes).toEqual([]);
  });
});
