// The processes of the sessions on Windows, from one process snapshot. A live session file can be forged, so a root
// counts only with the start time of its file, and each process must belong to the user of the node. The restricted
// and the admin instances of a node run as the same user, so this check does not tell them apart.
import { labelOf } from "../../sessions";
import type { ProcessReader, ProcessRow, SessionRoot } from "../../sessions";
import { splitCommandLine } from "./commandline";
import type { WinProcess } from "./memory";

export interface WinProcessDeps {
  snapshot: () => Promise<WinProcess[]>;
  /** `created` is the creation time in the snapshot: a pid that now names another process gives undefined. */
  commandLine: (pid: number, created?: bigint) => Promise<string | undefined>;
  /** The SID of the user of the process, or undefined when it cannot be read. `created` as for `commandLine`. */
  ownerSid: (pid: number, created?: bigint) => Promise<string | undefined>;
}

/** What one walk of a tree needs. */
interface Walk {
  own: string;
  children: Map<number, WinProcess[]>;
  targets: boolean;
}

function childrenOf(processes: WinProcess[]): Map<number, WinProcess[]> {
  const children = new Map<number, WinProcess[]>();

  for (const item of processes) {
    const list = children.get(item.ppid);
    if (list) list.push(item);
    else children.set(item.ppid, [item]);
  }

  return children;
}

/** Windows gives the pid of a dead process out again: the root counts only with the start time of its live file. */
function startOf({ pid, procStart }: SessionRoot, byPid: Map<number, WinProcess>): WinProcess | undefined {
  const start = byPid.get(pid);
  if (!start || procStart === undefined) return undefined;

  return String(start.created) === procStart ? start : undefined;
}

export class WinProcessReader implements ProcessReader {
  constructor(private readonly deps: WinProcessDeps) {}

  async read(roots: SessionRoot[], options: { targets: boolean }): Promise<Map<SessionRoot, ProcessRow[]>> {
    const trees = new Map<SessionRoot, ProcessRow[]>();
    if (roots.length === 0) return trees;
    // An unknown owner of the node would match an unknown owner of a process: then nothing counts.
    const own = await this.owner(process.pid);
    if (own === undefined) return trees;

    const processes = await this.deps.snapshot();
    const byPid = new Map(processes.map((item) => [item.pid, item]));
    const children = childrenOf(processes);

    for (const root of roots) {
      const start = startOf(root, byPid);
      if (!start) continue;
      const rows = await this.tree(start, { own, children, targets: options.targets });
      if (rows.length > 0) trees.set(root, rows);
    }

    return trees;
  }

  /** The rows under `start`, the root first. A process of another user, or a child older than its parent, hides its children. */
  private async tree(start: WinProcess, walk: Walk): Promise<ProcessRow[]> {
    const rows: ProcessRow[] = [];
    const seen = new Set<number>();
    const queue = [start];

    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.has(next.pid)) continue;
      seen.add(next.pid);
      if ((await this.owner(next.pid, next.created)) !== walk.own) continue;
      rows.push(await this.row(next, walk.targets));
      const parent = next;
      // A child that is older than its parent has a reused parent pid.
      queue.push(...(walk.children.get(parent.pid) ?? []).filter((child) => child.created >= parent.created));
    }

    return rows;
  }

  /** A failed read is an unknown owner, which refuses the process. */
  private owner(pid: number, created?: bigint): Promise<string | undefined> {
    return this.deps.ownerSid(pid, created).catch(() => undefined);
  }

  /** The command line is read only for targets. */
  private async row(item: WinProcess, targets: boolean): Promise<ProcessRow> {
    const { pid, ppid, created, privateBytes: bytes } = item;
    const name = item.name.replace(/\.exe$/i, "");
    const line = targets ? await this.deps.commandLine(pid, created).catch(() => undefined) : undefined;
    const target = line === undefined ? undefined : labelOf(name, splitCommandLine(line)).target;
    return target === undefined ? { pid, ppid, name, bytes } : { pid, ppid, name, target, bytes };
  }
}
