import type { ProcessNode } from "#contracts/processTrees";

/** One row of a reader: a process with its own memory, before the totals of the subtrees are known. */
export type ProcessRow = Omit<ProcessNode, "total">;

/** `uid` is set on Linux: each process of the tree must run as it. `procStart` is checked on Windows. */
export interface SessionRoot {
  pid: number;
  procStart?: string;
  uid?: number;
}

export interface ProcessReader {
  /**
   * The rows of the tree under each root, by the root object that was passed in, so that two claims of one pid stay
   * apart. A root that is gone or refused has no entry. One call reads the process table once.
   */
  read(roots: SessionRoot[], options: { targets: boolean }): Promise<Map<SessionRoot, ProcessRow[]>>;
}
