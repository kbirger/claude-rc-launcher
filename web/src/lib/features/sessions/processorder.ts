import type { ProcessNode, TreeUpdate } from "./api";

export type TreeItem = ProcessNode & { children: TreeItem[] };

/** What the dialog says for each status that has no tree. */
export const treeStatusText: Record<Exclude<TreeUpdate["status"], "ok">, string> = {
  loading: "Loading processes...",
  ended: "This session no longer runs.",
  offline: "The node is offline.",
  unsupported: "Update this node to see processes.",
  busy: "This node has too many open process trees.",
  error: "The node could not read the processes.",
};

const bySize = (left: ProcessNode, right: ProcessNode) => right.total - left.total || left.pid - right.pid;

/** A row of the loop above `start`: the first one that a walk up the parents meets twice. */
function loopRow(start: ProcessNode, byPid: Map<number, ProcessNode>): ProcessNode {
  const seen = new Set<number>();
  let current = start;

  while (!seen.has(current.pid)) {
    seen.add(current.pid);
    current = byPid.get(current.ppid) ?? current;
  }

  return current;
}

/**
 * The rows as trees, siblings by `total`, largest first. A row whose parent is absent is a root. A loop of parents (a
 * reused pid) is cut at one of its rows, so that each row shows once.
 */
export function processForest(processes: ProcessNode[]): TreeItem[] {
  const byPid = new Map(processes.map((node) => [node.pid, node]));
  const rows = [...byPid.values()].sort(bySize);
  const childrenOf = new Map<number, ProcessNode[]>();
  for (const row of rows) childrenOf.set(row.ppid, [...(childrenOf.get(row.ppid) ?? []), row]);
  const placed = new Set<number>();

  const build = (node: ProcessNode): TreeItem => {
    placed.add(node.pid);
    const children = (childrenOf.get(node.pid) ?? []).filter((child) => !placed.has(child.pid)).map(build);

    return { ...node, children };
  };

  const roots = rows.filter((row) => !byPid.has(row.ppid) || row.ppid === row.pid).map(build);

  for (const row of rows) {
    if (!placed.has(row.pid)) roots.push(build(loopRow(row, byPid)));
  }

  return roots.sort(bySize);
}
