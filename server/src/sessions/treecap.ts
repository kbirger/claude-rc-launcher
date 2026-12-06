// The cut of a process tree for an event: the totals of all rows, then the largest rows that fit.
import type { ProcessRow } from "./processes";

/** A row with the bytes of its whole subtree. */
export type ProcessNode = ProcessRow & { total: number };

/** The row and its parents, nearest first. A loop of parents (a reused pid) ends the walk. */
function lineOf(row: ProcessRow, byPid: Map<number, ProcessRow>): ProcessRow[] {
  const line: ProcessRow[] = [];
  const seen = new Set<number>();

  for (let next: ProcessRow | undefined = row; next && !seen.has(next.pid); next = byPid.get(next.ppid)) {
    seen.add(next.pid);
    line.push(next);
  }

  return line;
}

/** The pids of at most `max` rows: the largest by bytes first, each with all its parents, or not at all. */
function largest(rows: ProcessRow[], byPid: Map<number, ProcessRow>, max: number): Set<number> {
  const kept = new Set<number>();
  const bySize = [...rows].sort((left, right) => right.bytes - left.bytes || left.pid - right.pid);

  for (const row of bySize) {
    const missing = lineOf(row, byPid).filter((item) => !kept.has(item.pid));
    if (kept.size + missing.length > max) continue;
    for (const item of missing) kept.add(item.pid);
  }

  return kept;
}

/** Takes the fields one by one, so that nothing else of a row leaves the node. */
function nodeOf({ pid, ppid, name, target, bytes }: ProcessRow, total: number): ProcessNode {
  return { pid, ppid, name, ...(target === undefined ? {} : { target }), bytes, total };
}

export function treeNodes(rows: ProcessRow[], max = 200): { processes: ProcessNode[]; truncated?: true } {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const totals = new Map<number, number>();

  for (const row of rows) {
    for (const item of lineOf(row, byPid)) totals.set(item.pid, (totals.get(item.pid) ?? 0) + row.bytes);
  }

  const kept = largest(rows, byPid, max);
  const processes = rows.filter((row) => kept.has(row.pid)).map((row) => nodeOf(row, totals.get(row.pid) ?? row.bytes));

  return processes.length < rows.length ? { processes, truncated: true } : { processes };
}
