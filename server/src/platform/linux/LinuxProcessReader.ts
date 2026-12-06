// The processes of the sessions, from /proc. A live session file can be forged, so a pid is only read further when it
// runs as the user of the session.
import { labelOf } from "../../sessions";
import type { ProcessReader, ProcessRow, SessionRoot } from "../../sessions";
import { childMap } from "./memory";
import type { MemoryReads } from "./memory";

/** What one walk of a tree needs. */
interface Walk {
  uid: number;
  children: Map<number, number[]>;
  targets: boolean;
}

/** The real uid in the text of `/proc/<pid>/status`. */
const uidOf = (status: string) => /^Uid:\s+(\d+)/m.exec(status)?.[1];

const anonBytesOf = (status: string) => Number(/^RssAnon:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) * 1024;

export class LinuxProcessReader implements ProcessReader {
  constructor(private readonly reads: MemoryReads) {}

  async read(roots: SessionRoot[], options: { targets: boolean }): Promise<Map<SessionRoot, ProcessRow[]>> {
    const trees = new Map<SessionRoot, ProcessRow[]>();
    if (roots.length === 0) return trees;
    const children = await childMap(this.reads);

    for (const root of roots) {
      const { pid, uid } = root;
      if (uid === undefined) continue;
      const rows = await this.tree(pid, { uid, children, targets: options.targets });
      if (rows.length > 0) trees.set(root, rows);
    }

    return trees;
  }

  /** The rows under `root`, the root first. A refused or gone process hides its children. */
  private async tree(root: number, walk: Walk): Promise<ProcessRow[]> {
    const rows: ProcessRow[] = [];
    const seen = new Set<number>();
    const queue = [{ pid: root, ppid: await this.parentOf(root) }];

    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const { pid, ppid } = next;
      if (seen.has(pid)) continue;
      seen.add(pid);
      const row = await this.row(pid, ppid, walk);
      if (!row) continue;
      rows.push(row);
      queue.push(...(walk.children.get(pid) ?? []).map((child) => ({ pid: child, ppid: pid })));
    }

    return rows;
  }

  /** Undefined: the process is gone or its real uid is not that of the session. */
  private async row(pid: number, ppid: number, { uid, targets }: Walk): Promise<ProcessRow | undefined> {
    const status = await this.text(pid, "status");
    if (status === undefined || uidOf(status) !== String(uid)) return undefined;
    const comm = (await this.text(pid, "comm"))?.trimEnd();
    if (comm === undefined) return undefined;
    return { pid, ppid, ...(await this.label(pid, comm, targets)), bytes: anonBytesOf(status) };
  }

  /** The command line is read only for targets. */
  private async label(pid: number, comm: string, targets: boolean): Promise<{ name: string; target?: string }> {
    if (!targets) return { name: comm };
    return labelOf(comm, (await this.text(pid, "cmdline"))?.split("\0") ?? []);
  }

  /** Field 4 of stat. The name can hold ")", so count after the last one. */
  private async parentOf(pid: number): Promise<number> {
    const line = (await this.text(pid, "stat")) ?? "";
    const fields = line
      .slice(line.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/);
    return Number(fields.at(1) ?? 0);
  }

  private text(pid: number, file: string): Promise<string | undefined> {
    return this.reads.readFile(`/proc/${pid}/${file}`).catch(() => undefined);
  }
}
